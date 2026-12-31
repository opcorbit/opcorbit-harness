/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B3 Model, Atomic Budget Reservation & Unique Usage Ledger Verification Suite:
 * 1. Mandatory 7-check security/concurrency/isolation/revocation/restart matrix (runWb30CoreSecurityAndConcurrencySuite)
 * 2. Two concurrent over-limit budget reservations for the same billingOwner: strictly 1 accepted, 1 rejected + settlement & release
 * 3. Unique requestId ledger deduplication (zero double-booking) & idempotent late-receipt correction
 * 4. Multi-currency per-currency summation, costCents: null -> unknownCostRequestIds, zero dropdown fabrication & zero-side-effect GET browsing
 * 5. Unavailable/offline connection blocking (zero silent fallback / zero save) & compatibility validation
 * 6. Immutable in-flight (activeRunModelVersion) & historical (historicalModelVersion) snapshots across PATCH /bots/:id/model
 * 7. Multi-tenant / personal / project space isolation, router dispatch (collision-free with directory), prototype-pollution defense,
 *    transactional rollback, audit sanitization, append-only schema.sql audit, commercial isolation & realModelCalls === 0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Wb30RouterRegistry,
  createInMemoryWb30CoreHost,
  runWb30CoreSecurityAndConcurrencySuite,
  type Wb30ActorContext,
  type Wb30HttpMethod,
  type Wb30Result,
  type Wb30SecuritySuiteScenario,
  type Wb30Space,
} from '../../../src/wb30/core/index.ts';
import {
  createDirectoryService,
  registerDirectoryRoutes,
} from '../../../src/wb30/directory/index.ts';
import {
  InMemoryModelStore,
  WB30_MODEL_ROUTES,
  createModelService,
  registerModelRoutes,
  type BotUsageResult,
  type ModelConfigResult,
  type ModelServicePorts,
  type PatchBotModelResult,
} from '../../../src/wb30/model/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODEL_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/model');

const PERSONAL_SPACE: Wb30Space = Object.freeze({ kind: 'personal' });
const BUYCN_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-buycn',
});
const ORBIT_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-orbit',
});
const SECRET_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-secret',
});

function makeActor(overrides?: Partial<Wb30ActorContext>): Wb30ActorContext {
  return Object.freeze({
    tenantId: 'tenant-main',
    actorId: 'actor-owner-1',
    role: 'owner',
    deploymentId: 'deploy-local-01',
    bootGeneration: 1,
    policyEpoch: 2,
    controlEpoch: 1,
    ...overrides,
  });
}

async function dispatchRoute<T>(
  router: Wb30RouterRegistry,
  actor: Wb30ActorContext,
  method: Wb30HttpMethod,
  pathname: string,
  options?: Readonly<{
    query?: Readonly<Record<string, string>>;
    body?: unknown;
  }>,
): Promise<Wb30Result<T>> {
  const match = router.match(method, pathname);
  if (!match) {
    throw new Error(`No WB30 route matched ${method} ${pathname}`);
  }
  return (await match.spec.handler({
    method,
    pathname,
    params: match.params,
    query: options?.query ?? {},
    body: options?.body,
    actor,
  })) as Wb30Result<T>;
}

function setupModelHarness(options?: {
  snapshot?: string;
  onModelRevisionUpdated?: ModelServicePorts['onModelRevisionUpdated'];
  beforeBudgetReserveCommit?: ModelServicePorts['beforeBudgetReserveCommit'];
}) {
  const host = createInMemoryWb30CoreHost({
    initialIso: '2026-12-31T01:00:00.000Z',
    snapshot: options?.snapshot,
  });
  const store = new InMemoryModelStore({ clock: host.clock });
  host.registerTransactionalSlice(store);

  const service = createModelService({
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
    store,
    onModelRevisionUpdated: options?.onModelRevisionUpdated,
    beforeBudgetReserveCommit: options?.beforeBudgetReserveCommit,
  });

  registerModelRoutes(host.router, service);
  return { host, store, service };
}

describe('OOH-WB1230-BE-B3 Model Config, Atomic Budget Reservation & Unique Usage Ledger', () => {
  it('passes all 7 mandatory security, concurrency, isolation, revocation & restart checks via runWb30CoreSecurityAndConcurrencySuite', async () => {
    const createModelScenario = (
      existingSnapshot?: string,
    ): Wb30SecuritySuiteScenario => {
      const { host, store, service } = setupModelHarness({
        snapshot: existingSnapshot,
      });

      const authorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-alpha',
      });
      const unauthorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-forbidden',
      });

      const ownerActor = makeActor({ actorId: 'actor-owner', role: 'owner' });
      const secondWriterActor = makeActor({
        actorId: 'actor-member',
        role: 'member',
      });
      const readOnlyActor = makeActor({
        actorId: 'actor-readonly',
        role: 'readonly',
      });
      const reviewerActor = makeActor({
        actorId: 'actor-reviewer',
        role: 'reviewer',
      });
      const foreignTenantActor = makeActor({
        tenantId: 'tenant-foreign',
        actorId: 'actor-foreign',
        role: 'owner',
      });

      let mutationCount = 0;

      if (!existingSnapshot) {
        host.grantActor(ownerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(reviewerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-alpha'] });

        store.seedConnection({
          tenantId: ownerActor.tenantId,
          connectionId: 'conn-suite-1',
          label: 'Suite Offline Stub',
          status: 'available',
          executionChannel: 'offline-stub',
          supportedModelIds: [
            'initial',
            'concurrent-val',
            'original-val',
            'tampered-val',
            'writer-1-v2',
            'stale-overwrite-attempt',
            'owner-secret-value',
            'foreign-attempt',
            'wrong-project-attempt',
            'ro-attempt',
            'reviewer-attempt',
            'before-revoke',
            'persisted-before-restart',
            'will-be-rejected',
          ],
          allowedBillingOwners: ['billing-suite'],
          supportedCurrencies: ['CNY'],
        });

        store.seedBotModel({
          botId: 'bot-suite-model',
          tenantId: ownerActor.tenantId,
          ownerActorId: ownerActor.actorId,
          space: authorizedProjectSpace,
          defaultModelId: 'initial',
          connectionId: 'conn-suite-1',
          budgetCents: 10_000,
          currency: 'CNY',
          billingOwner: 'billing-suite',
          unavailablePolicyId: 'ask',
          policyEpoch: ownerActor.policyEpoch,
        });
      }

      return {
        ownerActor,
        secondWriterActor,
        readOnlyActor,
        reviewerActor,
        foreignTenantActor,
        unauthorizedProjectSpace,
        authorizedProjectSpace,

        async write({ actor, cmd, value }) {
          const current = await store.getBotModel(
            ownerActor.tenantId,
            'bot-suite-model',
          );
          const expectedModelRevision =
            cmd.expectedRevision ?? current?.modelRevision ?? 'modelrev-1';
          const res = await service.patchBotModel(actor, {
            ...cmd,
            botId: 'bot-suite-model',
            expectedModelRevision,
            defaultModelId: value,
            connectionId: 'conn-suite-1',
            budgetCents: 10_000,
            currency: 'CNY',
            billingOwner: 'billing-suite',
            unavailablePolicyId: 'ask',
          });
          if (!res.ok) return res;
          if (!res.replayed) {
            mutationCount += 1;
          }
          return {
            ok: true,
            httpStatus: res.httpStatus,
            replayed: res.replayed,
            data: Object.freeze({
              receipt: res.data.receipt,
              value,
            }),
          };
        },

        async readCurrentState() {
          const found = await store.getBotModel(
            ownerActor.tenantId,
            'bot-suite-model',
          );
          if (!found) {
            throw new Error('Expected bot-suite-model to exist.');
          }
          return Object.freeze({
            revision: found.modelRevision,
            value: found.defaultModelId,
          });
        },

        getMutationCount() {
          return mutationCount;
        },

        lookupOperation(actor, operationId) {
          return host.lookupOperation(actor, operationId);
        },

        revokeActor(tenantId, actorId) {
          host.revokeActor(tenantId, actorId);
        },

        async restartFromSnapshot() {
          return createModelScenario(host.serializeSnapshot());
        },
      };
    };

    const report = await runWb30CoreSecurityAndConcurrencySuite(
      createModelScenario,
      { throwOnFailure: true },
    );

    expect(report.allPassed).toBe(true);
    expect(report.checks).toHaveLength(7);
    expect(report.checks.map((c) => c.name)).toEqual([
      'concurrentSameKeySingleExecution',
      'sameKeyDifferentPayloadRejected',
      'optimisticLockRevisionConflict',
      'crossTenantAndCrossProjectIsolation',
      'readOnlyRoleRejected',
      'revokedActorReplayBlocked',
      'restartSnapshotReadback',
    ]);
  });

  it('atomically reserves per-billingOwner budget so two concurrent over-limit requests allow strictly 1 and reject 1, then settles and releases cleanly', async () => {
    let hookCalls = 0;
    const { host, store, service } = setupModelHarness({
      // Inject async scheduling delay inside the critical section to prove true serialization.
      beforeBudgetReserveCommit: async () => {
        hookCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
      },
    });

    const owner = makeActor({ actorId: 'owner-budget', role: 'owner' });
    const member = makeActor({ actorId: 'member-budget', role: 'member' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(member, { allowedProjectIds: ['proj-buycn'] });

    store.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-team-cny',
      label: 'Team API',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['gemini-4-neon', 'gpt-6-astra'],
      allowedBillingOwners: ['team-buycn'],
      supportedCurrencies: ['CNY'],
    });

    // Two different bots share the SAME billingOwner (`team-buycn`) with aggregate limit 1000 cents!
    store.seedOwnerBudget({
      tenantId: owner.tenantId,
      billingOwner: 'team-buycn',
      currency: 'CNY',
      limitCents: 1000,
    });
    store.seedBotModel({
      botId: 'bot-a',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-team-cny',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'team-buycn',
      policyEpoch: owner.policyEpoch,
    });
    store.seedBotModel({
      botId: 'bot-b',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      defaultModelId: 'gpt-6-astra',
      connectionId: 'conn-team-cny',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'team-buycn',
      policyEpoch: owner.policyEpoch,
    });

    // Concurrent over-limit pair: 600 + 600 = 1200 > 1000. Strictly 1 MUST succeed, 1 MUST be rejected!
    const [resA, resB] = await Promise.all([
      service.reserveBudget(owner, {
        operationId: 'op-reserve-concurrent-1',
        space: BUYCN_SPACE,
        expectedRevision: 'modelrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-a',
        runId: 'run-c1',
        requestId: 'req-c1',
        estimatedCostCents: 600,
        currency: 'CNY',
        actualExecutionChannel: 'offline-stub',
        actualModelVersion: 'offline-stub-v1',
      }),
      service.reserveBudget(member, {
        operationId: 'op-reserve-concurrent-2',
        space: BUYCN_SPACE,
        expectedRevision: 'modelrev-1',
        expectedPolicyEpoch: member.policyEpoch,
        botId: 'bot-b',
        runId: 'run-c2',
        requestId: 'req-c2',
        estimatedCostCents: 600,
        currency: 'CNY',
        actualExecutionChannel: 'offline-stub',
        actualModelVersion: 'offline-stub-v1',
      }),
    ]);

    expect(hookCalls).toBe(2);
    const accepted = [resA, resB].filter((r) => r.ok);
    const rejected = [resA, resB].filter((r) => !r.ok);
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = accepted[0]!;
    const loser = rejected[0]!;
    if (!winner.ok || loser.ok) {
      throw new Error('Expected exactly one accepted and one rejected reservation.');
    }

    expect(winner.httpStatus).toBe(201);
    expect(winner.data.reservation.state).toBe('reserved');
    expect(winner.data.reservation.reservedCents).toBe(600);
    expect(winner.data.ownerBudget.usedCents).toBe(600);
    expect(winner.data.ownerBudget.remainingCents).toBe(400);

    expect(loser.httpStatus).toBe(422);
    expect(loser.error.code).toBe('CAPABILITY_UNSUPPORTED');
    expect(loser.error.details?.reason).toBe('budget_exceeded');
    expect(store.getBudgetReservationCount(owner.tenantId)).toBe(1);

    // Same-key replay of winning reservation does NOT double-reserve.
    const winnerActor = resA.ok ? owner : member;
    const winnerOp = resA.ok
      ? 'op-reserve-concurrent-1'
      : 'op-reserve-concurrent-2';
    const winnerBot = winner.data.reservation.botId;
    const winnerRun = winner.data.reservation.runId;
    const winnerReq = winner.data.reservation.requestId;

    const replayWinner = await service.reserveBudget(winnerActor, {
      operationId: winnerOp,
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: winnerActor.policyEpoch,
      botId: winnerBot,
      runId: winnerRun,
      requestId: winnerReq,
      estimatedCostCents: 600,
      currency: 'CNY',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
    });
    expect(replayWinner.ok).toBe(true);
    if (replayWinner.ok) {
      expect(replayWinner.replayed).toBe(true);
      expect(replayWinner.data.reservation.reservationId).toBe(
        winner.data.reservation.reservationId,
      );
    }
    expect(store.getBudgetReservationCount(owner.tenantId)).toBe(1);

    // Settle winner at actual 420 cents -> unused 180 cents immediately released (remaining = 580).
    const settled = await service.settleBudget(winnerActor, {
      operationId: 'op-settle-1',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: winnerActor.policyEpoch,
      botId: winnerBot,
      runId: winnerRun,
      requestId: winnerReq,
      settlementReceiptId: 'rcpt-usage-1',
      inputTokens: 89,
      outputTokens: 48,
      totalTokens: 137,
      actualCostCents: 420,
      currency: 'CNY',
      runState: 'completed',
    });
    expect(settled.ok).toBe(true);
    if (settled.ok) {
      expect(settled.data.reservation.state).toBe('settled');
      expect(settled.data.reservation.settledCents).toBe(420);
      expect(settled.data.ownerBudget.reservedCents).toBe(0);
      expect(settled.data.ownerBudget.settledCents).toBe(420);
      expect(settled.data.ownerBudget.remainingCents).toBe(580);
    }

    // Releasing an already settled reservation is rejected with 409 REVISION_CONFLICT.
    const badRelease = await service.releaseBudget(winnerActor, {
      operationId: 'op-bad-release',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: winnerActor.policyEpoch,
      botId: winnerBot,
      runId: winnerRun,
      requestId: winnerReq,
      reason: 'late_cancel',
    });
    expect(badRelease.ok).toBe(false);
    if (!badRelease.ok) {
      expect(badRelease.httpStatus).toBe(409);
      expect(badRelease.error.code).toBe('REVISION_CONFLICT');
    }

    // Now a 500-cent request fits within the 580-cent remaining budget, then gets released cleanly.
    const res3 = await service.reserveBudget(owner, {
      operationId: 'op-reserve-3',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-a',
      runId: 'run-c3',
      requestId: 'req-c3',
      estimatedCostCents: 500,
      currency: 'CNY',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
    });
    expect(res3.ok).toBe(true);
    if (res3.ok) {
      expect(res3.data.ownerBudget.usedCents).toBe(920);
      expect(res3.data.ownerBudget.remainingCents).toBe(80);
    }

    const released3 = await service.releaseBudget(owner, {
      operationId: 'op-release-3',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-a',
      runId: 'run-c3',
      requestId: 'req-c3',
      reason: 'aborted_before_billing',
      runState: 'stopped',
    });
    expect(released3.ok).toBe(true);
    if (released3.ok) {
      expect(released3.data.reservation.state).toBe('released');
      expect(released3.data.ownerBudget.usedCents).toBe(420);
      expect(released3.data.ownerBudget.remainingCents).toBe(580);
    }
    expect(host.executor.realModelCalls).toBe(0);
  });

  it('deduplicates usage strictly by requestId (zero double-booking) and applies idempotent late-receipt corrections', async () => {
    const { host, store, service } = setupModelHarness();
    const owner = makeActor({ actorId: 'owner-ledger', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-byok-1',
      label: 'BYOK Primary',
      status: 'available',
      executionChannel: 'byok',
      supportedModelIds: ['gemini-4-neon'],
      allowedBillingOwners: ['team-buycn'],
      supportedCurrencies: ['CNY'],
    });
    store.seedOwnerBudget({
      tenantId: owner.tenantId,
      billingOwner: 'team-buycn',
      currency: 'CNY',
      limitCents: 2000,
    });
    store.seedBotModel({
      botId: 'bot-ledger',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-byok-1',
      budgetCents: 2000,
      currency: 'CNY',
      billingOwner: 'team-buycn',
      policyEpoch: owner.policyEpoch,
    });

    // 1. Reserve 500 cents for req-unique-1.
    const reserved = await service.reserveBudget(owner, {
      operationId: 'op-r1',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-u1',
      requestId: 'req-unique-1',
      estimatedCostCents: 500,
      currency: 'CNY',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
    });
    expect(reserved.ok).toBe(true);

    // 2. Provisional settlement with tokens known (137) but costCents === null (pending provider ticket).
    const provisional = await service.settleBudget(owner, {
      operationId: 'op-s1-provisional',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-u1',
      requestId: 'req-unique-1',
      settlementReceiptId: 'rcpt-provisional-1',
      inputTokens: 89,
      outputTokens: 48,
      totalTokens: 137,
      actualCostCents: null,
      currency: null,
      recordedAt: '2026-12-31T02:00:00.000Z',
    });
    expect(provisional.ok).toBe(true);
    if (provisional.ok) {
      // Conservative budget hold stays reserved until verified cost arrives.
      expect(provisional.data.reservation.state).toBe('reserved');
      expect(provisional.data.ownerBudget.reservedCents).toBe(500);
      expect(provisional.data.ledgerEntry.costCents).toBeNull();
      expect(provisional.data.ledgerEntry.costStatus).toBe('pending_verification');
      expect(provisional.data.ledgerEntry.tokens).toBe(137);
      expect(provisional.data.ledgerEntry.modelVersion).toBe('offline-stub-v1');
      expect(provisional.data.ledgerEntry.actualExecutionChannel).toBe('offline-stub');
    }

    // Re-ingesting identical A1 usage record under a new operationId MUST deduplicate (0 double-booking!).
    const duplicateIngest = await service.recordUsageFromRun(owner, {
      operationId: 'op-dup-ingest-1',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-u1',
      requestId: 'req-unique-1',
      receiptId: 'rcpt-provisional-1',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-byok-1',
      billingOwner: 'team-buycn',
      inputTokens: 89,
      outputTokens: 48,
      totalTokens: 137,
      costCents: null,
      currency: null,
    });
    expect(duplicateIngest.ok).toBe(true);
    if (duplicateIngest.ok) {
      expect(duplicateIngest.data.deduplicated).toBe(true);
      expect(duplicateIngest.data.corrected).toBe(false);
    }
    expect(store.getUsageLedgerCount(owner.tenantId)).toBe(1);

    // Attempting to hijack req-unique-1 with a different runId -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH.
    const hijack = await service.recordUsageFromRun(owner, {
      operationId: 'op-hijack-1',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-OTHER',
      requestId: 'req-unique-1',
      receiptId: 'rcpt-hijack',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-byok-1',
      billingOwner: 'team-buycn',
      inputTokens: 10,
      outputTokens: 10,
      totalTokens: 20,
      costCents: 99,
      currency: 'CNY',
    });
    expect(hijack.ok).toBe(false);
    if (!hijack.ok) {
      expect(hijack.httpStatus).toBe(409);
      expect(hijack.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // Usage query before late receipt: req-unique-1 listed in unknownCostRequestIds, 0 fabricated cost.
    const beforeLate = await service.getBotUsage(owner, {
      botId: 'bot-ledger',
      from: '2026-12-31',
      to: '2026-12-31',
    });
    expect(beforeLate.ok).toBe(true);
    if (beforeLate.ok) {
      expect(beforeLate.data.entries).toHaveLength(1);
      expect(beforeLate.data.entries[0]?.costCents).toBeNull();
      expect(beforeLate.data.knownCostCentsByCurrency).toEqual({});
      expect(beforeLate.data.unknownCostRequestIds).toEqual(['req-unique-1']);
    }

    // 3. Late receipt arrives with verified 340 CNY cents -> updates SINGLE row & settles reservation.
    const late1 = await service.reconcileLateReceipt(owner, {
      operationId: 'op-late-1',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-u1',
      requestId: 'req-unique-1',
      receiptId: 'rcpt-late-verified-1',
      costCents: 340,
      currency: 'CNY',
    });
    expect(late1.ok).toBe(true);
    if (late1.ok) {
      expect(late1.data.corrected).toBe(true);
      expect(late1.data.deduplicated).toBe(false);
      expect(late1.data.entry.costCents).toBe(340);
      expect(late1.data.entry.receiptRevision).toBe(2);
      expect(late1.data.reservation?.state).toBe('settled');
      expect(late1.data.reservation?.settledCents).toBe(340);
      expect(late1.data.ownerBudget?.reservedCents).toBe(0);
      expect(late1.data.ownerBudget?.settledCents).toBe(340);
      expect(late1.data.ownerBudget?.remainingCents).toBe(1660);
    }
    expect(store.getUsageLedgerCount(owner.tenantId)).toBe(1);

    // 4. Replaying the exact same late receipt under a brand-new operationId is idempotent (0 double-booking).
    const late1Replay = await service.reconcileLateReceipt(owner, {
      operationId: 'op-late-1-retry-new-op',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-u1',
      requestId: 'req-unique-1',
      receiptId: 'rcpt-late-verified-1',
      costCents: 340,
      currency: 'CNY',
    });
    expect(late1Replay.ok).toBe(true);
    if (late1Replay.ok) {
      expect(late1Replay.data.deduplicated).toBe(true);
      expect(late1Replay.data.corrected).toBe(false);
      expect(late1Replay.data.ownerBudget?.settledCents).toBe(340);
    }
    expect(store.getUsageLedgerCount(owner.tenantId)).toBe(1);

    // 5. Amended late receipt (340 -> 385 cents) corrects in-place (total becomes 385, NOT 340+385=725).
    const late2 = await service.reconcileLateReceipt(owner, {
      operationId: 'op-late-2-amend',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-u1',
      requestId: 'req-unique-1',
      receiptId: 'rcpt-late-amended-2',
      costCents: 385,
      currency: 'CNY',
    });
    expect(late2.ok).toBe(true);
    if (late2.ok) {
      expect(late2.data.corrected).toBe(true);
      expect(late2.data.entry.receiptRevision).toBe(3);
      expect(late2.data.entry.costCents).toBe(385);
      expect(late2.data.ownerBudget?.settledCents).toBe(385);
      expect(late2.data.ownerBudget?.remainingCents).toBe(1615);
    }
    expect(store.getUsageLedgerCount(owner.tenantId)).toBe(1);

    const afterLate = await service.getBotUsage(owner, {
      botId: 'bot-ledger',
      from: '2026-12-31',
      to: '2026-12-31',
    });
    expect(afterLate.ok).toBe(true);
    if (afterLate.ok) {
      expect(afterLate.data.entries).toHaveLength(1);
      expect(afterLate.data.knownCostCentsByCurrency).toEqual({ CNY: 385 });
      expect(afterLate.data.unknownCostRequestIds).toEqual([]);
    }
    expect(host.executor.realModelCalls).toBe(0);
  });

  it('aggregates multi-currency usage separately, lists costCents: null in unknownCostRequestIds, and guarantees GET browsing creates 0 new requests', async () => {
    const { host, store, service } = setupModelHarness();
    const owner = makeActor({ actorId: 'owner-multi-ccy', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-multi',
      label: 'Multi-Currency Connection',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['gemini-4-neon'],
      allowedBillingOwners: ['team-buycn'],
      supportedCurrencies: ['CNY', 'USD'],
    });
    store.seedBotModel({
      botId: 'bot-multi',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-multi',
      budgetCents: 5000,
      currency: 'CNY',
      billingOwner: 'team-buycn',
      policyEpoch: owner.policyEpoch,
    });

    // Seed CNY entries (320 + 0 + 180 = 500), USD entries (125 + 75 = 200),
    // two null-cost entries, and one out-of-range entry.
    store.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-cny-1',
      runId: 'run-1',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-multi',
      billingOwner: 'team-buycn',
      inputTokens: 100,
      outputTokens: 50,
      costCents: 320,
      currency: 'CNY',
      recordedAt: '2026-12-30T03:00:00.000Z',
    });
    store.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-cny-zero',
      runId: 'run-2',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-multi',
      billingOwner: 'team-buycn',
      inputTokens: 40,
      outputTokens: 20,
      costCents: 0,
      currency: 'CNY',
      recordedAt: '2026-12-30T04:00:00.000Z',
    });
    store.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-cny-2',
      runId: 'run-3',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'byok',
      actualModelVersion: 'gemini-4-neon-202612',
      connectionId: 'conn-multi',
      billingOwner: 'team-buycn',
      inputTokens: 200,
      outputTokens: 100,
      costCents: 180,
      currency: 'CNY',
      recordedAt: '2026-12-31T02:00:00.000Z',
    });
    store.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-usd-1',
      runId: 'run-4',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'byok',
      actualModelVersion: 'gpt-6.3-astra',
      connectionId: 'conn-multi',
      billingOwner: 'team-buycn',
      inputTokens: 300,
      outputTokens: 100,
      costCents: 125,
      currency: 'USD',
      recordedAt: '2026-12-31T03:00:00.000Z',
    });
    store.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-usd-2',
      runId: 'run-5',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'byok',
      actualModelVersion: 'gpt-6.3-astra',
      connectionId: 'conn-multi',
      billingOwner: 'team-buycn',
      inputTokens: 120,
      outputTokens: 80,
      costCents: 75,
      currency: 'USD',
      recordedAt: '2026-12-31T04:00:00.000Z',
    });
    store.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-unknown-b',
      runId: 'run-6',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'byos_internal_self_use',
      actualModelVersion: 'byos-agy-local',
      connectionId: 'conn-multi',
      billingOwner: 'team-buycn',
      inputTokens: null,
      outputTokens: null,
      costCents: null,
      currency: null,
      recordedAt: '2026-12-31T05:00:00.000Z',
    });
    store.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-unknown-a',
      runId: 'run-7',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-multi',
      billingOwner: 'team-buycn',
      inputTokens: 60,
      outputTokens: 40,
      costCents: null,
      currency: 'CNY',
      recordedAt: '2026-12-31T06:00:00.000Z',
    });
    // Out-of-window entry (2026-12-25) must be excluded.
    store.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-old',
      runId: 'run-old',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-multi',
      billingOwner: 'team-buycn',
      inputTokens: 50,
      outputTokens: 50,
      costCents: 999,
      currency: 'CNY',
      recordedAt: '2026-12-25T01:00:00.000Z',
    });

    const ledgerCountBefore = store.getUsageLedgerCount(owner.tenantId);
    const auditsBefore = (await host.auditStore.listByTenant(owner.tenantId))
      .length;
    const observedBefore = host.executor.listObservedRequests().length;

    // Browse GET /model and GET /usage 5 times: 0 writes, 0 new requests, exact sums.
    for (let i = 0; i < 5; i += 1) {
      const modelRes = await dispatchRoute<ModelConfigResult>(
        host.router,
        owner,
        'GET',
        '/api/plane1/ip01/wb30/bots/bot-multi/model',
      );
      expect(modelRes.ok).toBe(true);

      const usageRes = await dispatchRoute<BotUsageResult>(
        host.router,
        owner,
        'GET',
        '/api/plane1/ip01/wb30/bots/bot-multi/usage',
        { query: { from: '2026-12-30', to: '2026-12-31' } },
      );
      expect(usageRes.ok).toBe(true);
      if (usageRes.ok) {
        expect(usageRes.data.entries).toHaveLength(7);
        expect(usageRes.data.knownCostCentsByCurrency).toEqual({
          CNY: 500,
          USD: 200,
        });
        expect(usageRes.data.unknownCostRequestIds).toEqual([
          'req-unknown-a',
          'req-unknown-b',
        ]);
        const unknownB = usageRes.data.entries.find(
          (e) => e.requestId === 'req-unknown-b',
        );
        expect(unknownB?.tokens).toBeNull();
        expect(unknownB?.costCents).toBeNull();
        expect(unknownB?.actualExecutionChannel).toBe('byos_internal_self_use');
        expect(unknownB?.modelVersion).toBe('byos-agy-local');
      }
    }

    expect(store.getUsageLedgerCount(owner.tenantId)).toBe(ledgerCountBefore);
    expect((await host.auditStore.listByTenant(owner.tenantId)).length).toBe(
      auditsBefore,
    );
    expect(host.executor.listObservedRequests().length).toBe(observedBefore);
    expect(host.executor.realModelCalls).toBe(0);

    // Invalid date range (`from > to`) rejected with 400 VALIDATION_ERROR.
    const badRange = await dispatchRoute(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-multi/usage',
      { query: { from: '2026-12-31', to: '2026-12-29' } },
    );
    expect(badRange.ok).toBe(false);
    if (!badRange.ok) {
      expect(badRange.httpStatus).toBe(400);
      expect(badRange.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('blocks offline/unavailable connections on PATCH and reserveBudget with zero silent fallback, and preserves immutable active/historical snapshots', async () => {
    const revUpdates: Array<{ botId: string; modelRevision: string }> = [];
    const { host, store, service } = setupModelHarness({
      onModelRevisionUpdated: async (_actor, info) => {
        revUpdates.push({
          botId: info.botId,
          modelRevision: info.modelRevision,
        });
      },
    });
    const owner = makeActor({ actorId: 'owner-snap', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-stub-1',
      label: 'Stub Connection v1',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['model-alpha'],
      allowedBillingOwners: ['owner-alpha'],
      supportedCurrencies: ['CNY'],
    });
    store.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-byok-2',
      label: 'BYOK Connection v2',
      status: 'available',
      executionChannel: 'byok',
      supportedModelIds: ['model-beta'],
      allowedBillingOwners: ['owner-beta'],
      supportedCurrencies: ['CNY'],
    });
    store.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-offline',
      label: 'Offline Gateway',
      status: 'offline',
      unavailableReason: 'upstream_healthcheck_failed',
      executionChannel: 'byok',
      supportedModelIds: ['model-gamma'],
      allowedBillingOwners: ['owner-alpha'],
      supportedCurrencies: ['CNY'],
    });
    store.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-unavailable',
      label: 'Disabled Endpoint',
      status: 'unavailable',
      unavailableReason: 'credentials_revoked',
      executionChannel: 'n1x_vllm',
      supportedModelIds: ['model-delta'],
      allowedBillingOwners: ['owner-alpha'],
      supportedCurrencies: ['CNY'],
    });

    store.seedBotModel({
      botId: 'bot-snap',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      defaultModelId: 'model-alpha',
      connectionId: 'conn-stub-1',
      budgetCents: 3000,
      currency: 'CNY',
      billingOwner: 'owner-alpha',
      unavailablePolicyId: 'ask',
      policyEpoch: owner.policyEpoch,
    });

    // 1. Record a historical completed run (`historicalModelVersion = 'offline-stub-v1'`).
    const histRecord = await service.recordUsageFromRun(owner, {
      operationId: 'op-hist-1',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-snap',
      runId: 'run-hist-1',
      requestId: 'req-hist-1',
      receiptId: 'rcpt-hist-1',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'model-alpha',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-stub-1',
      billingOwner: 'owner-alpha',
      inputTokens: 50,
      outputTokens: 30,
      totalTokens: 80,
      costCents: 100,
      currency: 'CNY',
      recordedAt: '2026-12-31T01:10:00.000Z',
      runState: 'completed',
    });
    expect(histRecord.ok).toBe(true);

    // 2. Start an active/in-flight run (`activeRunModelVersion = 'offline-stub-v1'`).
    const activeReserve = await service.reserveBudget(owner, {
      operationId: 'op-active-1',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-snap',
      runId: 'run-active-1',
      requestId: 'req-active-1',
      estimatedCostCents: 400,
      currency: 'CNY',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
    });
    expect(activeReserve.ok).toBe(true);

    // 3. Attempting to PATCH to offline connection -> 422, ZERO silent fallback, revision stays modelrev-1!
    const offlinePatch = await dispatchRoute<PatchBotModelResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-snap/model',
      {
        body: {
          operationId: 'op-patch-offline',
          space: BUYCN_SPACE,
          expectedRevision: 'modelrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedModelRevision: 'modelrev-1',
          defaultModelId: 'model-gamma',
          connectionId: 'conn-offline',
          budgetCents: 3000,
          currency: 'CNY',
          billingOwner: 'owner-alpha',
          unavailablePolicyId: 'ask',
        },
      },
    );
    expect(offlinePatch.ok).toBe(false);
    if (!offlinePatch.ok) {
      expect(offlinePatch.httpStatus).toBe(422);
      expect(offlinePatch.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(offlinePatch.error.details?.silentFallbackBlocked).toBe(true);
      expect(offlinePatch.error.details?.connectionStatus).toBe('offline');
    }

    // 4. Attempting to PATCH to unavailable connection -> 422, ZERO silent fallback!
    const unavailablePatch = await service.patchBotModel(owner, {
      operationId: 'op-patch-unavailable',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-snap',
      expectedModelRevision: 'modelrev-1',
      defaultModelId: 'model-delta',
      connectionId: 'conn-unavailable',
      budgetCents: 3000,
      currency: 'CNY',
      billingOwner: 'owner-alpha',
      unavailablePolicyId: 'ask',
    });
    expect(unavailablePatch.ok).toBe(false);
    if (!unavailablePatch.ok) {
      expect(unavailablePatch.httpStatus).toBe(422);
      expect(unavailablePatch.error.details?.silentFallbackBlocked).toBe(true);
      expect(unavailablePatch.error.details?.connectionStatus).toBe('unavailable');
    }

    // 5. Attempting to PATCH with a forbidden silent-fallback policy -> 422!
    const silentPolicyPatch = await service.patchBotModel(owner, {
      operationId: 'op-patch-silent-policy',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-snap',
      expectedModelRevision: 'modelrev-1',
      defaultModelId: 'model-beta',
      connectionId: 'conn-byok-2',
      budgetCents: 3000,
      currency: 'CNY',
      billingOwner: 'owner-beta',
      unavailablePolicyId: 'silent_fallback',
    });
    expect(silentPolicyPatch.ok).toBe(false);
    if (!silentPolicyPatch.ok) {
      expect(silentPolicyPatch.httpStatus).toBe(422);
      expect(silentPolicyPatch.error.code).toBe('CAPABILITY_UNSUPPORTED');
    }

    // Confirm config & modelRevision stayed completely untouched after all rejections.
    const unchanged = await service.getBotModel(owner, { botId: 'bot-snap' });
    expect(unchanged.ok).toBe(true);
    if (unchanged.ok) {
      expect(unchanged.data.modelRevision).toBe('modelrev-1');
      expect(unchanged.data.defaultModelId).toBe('model-alpha');
      expect(unchanged.data.connectionId).toBe('conn-stub-1');
      expect(unchanged.data.connectionStatus).toBe('available');
    }
    expect(revUpdates).toHaveLength(0);

    // 6. Valid PATCH to available conn-byok-2 -> advances ONLY modelRevision to modelrev-2!
    const validPatch = await dispatchRoute<PatchBotModelResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-snap/model',
      {
        body: {
          operationId: 'op-patch-valid-v2',
          space: BUYCN_SPACE,
          expectedRevision: 'modelrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedModelRevision: 'modelrev-1',
          defaultModelId: 'model-beta',
          connectionId: 'conn-byok-2',
          budgetCents: 2500,
          currency: 'CNY',
          billingOwner: 'owner-beta',
          unavailablePolicyId: 'stop',
        },
      },
    );
    expect(validPatch.ok).toBe(true);
    if (validPatch.ok) {
      expect(validPatch.data.modelRevision).toBe('modelrev-2');
      expect(validPatch.data.receipt.serverVerified).toBe(true);
    }
    expect(revUpdates).toEqual([
      { botId: 'bot-snap', modelRevision: 'modelrev-2' },
    ]);

    // 7. Verify historical & active run snapshots remain 100% IMMUTABLE after PATCH!
    const histSnap = await service.getRunModelSnapshot(owner, {
      runId: 'run-hist-1',
    });
    const activeSnap = await service.getRunModelSnapshot(owner, {
      runId: 'run-active-1',
    });
    expect(histSnap.ok).toBe(true);
    expect(activeSnap.ok).toBe(true);
    if (histSnap.ok && activeSnap.ok) {
      expect(histSnap.data.actualModelVersion).toBe('offline-stub-v1');
      expect(histSnap.data.modelRevisionSnapshot).toBe('modelrev-1');
      expect(histSnap.data.configuredModelId).toBe('model-alpha');
      expect(histSnap.data.connectionId).toBe('conn-stub-1');

      expect(activeSnap.data.runState).toBe('active');
      expect(activeSnap.data.actualModelVersion).toBe('offline-stub-v1');
      expect(activeSnap.data.modelRevisionSnapshot).toBe('modelrev-1');
      expect(activeSnap.data.configuredModelId).toBe('model-alpha');
      expect(activeSnap.data.connectionId).toBe('conn-stub-1');
    }

    // Settling the in-flight run AFTER the PATCH still writes its original v1 snapshot to the ledger!
    const activeSettled = await service.settleBudget(owner, {
      operationId: 'op-active-settle-1',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-snap',
      runId: 'run-active-1',
      requestId: 'req-active-1',
      settlementReceiptId: 'rcpt-active-1',
      inputTokens: 70,
      outputTokens: 30,
      totalTokens: 100,
      actualCostCents: 220,
      currency: 'CNY',
      recordedAt: '2026-12-31T01:20:00.000Z',
    });
    expect(activeSettled.ok).toBe(true);
    if (activeSettled.ok) {
      expect(activeSettled.data.ledgerEntry.modelRevisionSnapshot).toBe(
        'modelrev-1',
      );
      expect(activeSettled.data.ledgerEntry.modelVersion).toBe(
        'offline-stub-v1',
      );
      expect(activeSettled.data.ledgerEntry.configuredModelId).toBe(
        'model-alpha',
      );
      expect(activeSettled.data.ledgerEntry.connectionId).toBe('conn-stub-1');
    }

    // 8. A NEW run reserved after PATCH picks up modelrev-2 / model-beta / conn-byok-2!
    const newRun = await service.reserveBudget(owner, {
      operationId: 'op-new-run-v2',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-2',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-snap',
      runId: 'run-new-v2',
      requestId: 'req-new-v2',
      estimatedCostCents: 300,
      currency: 'CNY',
      actualExecutionChannel: 'byok',
      actualModelVersion: 'model-beta-202612',
    });
    expect(newRun.ok).toBe(true);
    if (newRun.ok) {
      expect(newRun.data.snapshot.modelRevisionSnapshot).toBe('modelrev-2');
      expect(newRun.data.snapshot.configuredModelId).toBe('model-beta');
      expect(newRun.data.snapshot.connectionId).toBe('conn-byok-2');
      expect(newRun.data.snapshot.actualModelVersion).toBe('model-beta-202612');
    }

    // 9. If conn-byok-2 subsequently goes offline, GET reports 'offline' and new reserveBudget is blocked (0 silent reroute)!
    store.setConnectionStatus(
      owner.tenantId,
      'conn-byok-2',
      'offline',
      'gateway_timeout',
    );
    const readOffline = await service.getBotModel(owner, { botId: 'bot-snap' });
    expect(readOffline.ok).toBe(true);
    if (readOffline.ok) {
      expect(readOffline.data.connectionStatus).toBe('offline');
      expect(readOffline.data.connectionStatusReason).toBe('gateway_timeout');
    }

    const blockedRun = await service.reserveBudget(owner, {
      operationId: 'op-blocked-offline-run',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-2',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-snap',
      runId: 'run-blocked-offline',
      requestId: 'req-blocked-offline',
      estimatedCostCents: 200,
      currency: 'CNY',
      actualExecutionChannel: 'byok',
      actualModelVersion: 'model-beta-202612',
    });
    expect(blockedRun.ok).toBe(false);
    if (!blockedRun.ok) {
      expect(blockedRun.httpStatus).toBe(422);
      expect(blockedRun.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(blockedRun.error.details?.silentFallbackBlocked).toBe(true);
    }
    expect(host.executor.realModelCalls).toBe(0);
  });

  it('enforces multi-tenant/personal/project isolation, zero route collision with A4 directory, prototype-pollution defense, tx rollback, append-only DDL & commercial isolation', async () => {
    const { host, store, service } = setupModelHarness();

    // Register A4 Directory routes on the EXACT SAME router to prove zero route collisions!
    const directoryService = createDirectoryService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
    });
    registerDirectoryRoutes(host.router, directoryService);
    expect(host.router.has('GET', WB30_MODEL_ROUTES.getBotModel)).toBe(true);
    expect(host.router.has('PATCH', WB30_MODEL_ROUTES.patchBotModel)).toBe(true);
    expect(host.router.has('GET', WB30_MODEL_ROUTES.getBotUsage)).toBe(true);

    const alice = makeActor({ actorId: 'actor-alice', role: 'owner' });
    const bob = makeActor({ actorId: 'actor-bob', role: 'member' });
    const foreign = makeActor({
      tenantId: 'tenant-other',
      actorId: 'actor-alice',
      role: 'owner',
    });

    host.grantActor(alice, { allowedProjectIds: ['proj-buycn', 'proj-orbit'] });
    host.grantActor(bob, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(foreign, { allowedProjectIds: ['proj-buycn'] });

    store.seedConnection({
      tenantId: alice.tenantId,
      connectionId: 'conn-1',
      label: 'Standard',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['m1', 'm2'],
      allowedBillingOwners: ['owner-1'],
      supportedCurrencies: ['CNY'],
    });
    store.seedBotModel({
      botId: 'bot-alice-personal',
      tenantId: alice.tenantId,
      ownerActorId: alice.actorId,
      space: PERSONAL_SPACE,
      defaultModelId: 'm1',
      connectionId: 'conn-1',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-1',
      policyEpoch: alice.policyEpoch,
    });
    store.seedBotModel({
      botId: 'bot-shared',
      tenantId: alice.tenantId,
      ownerActorId: alice.actorId,
      space: BUYCN_SPACE,
      allowedSpaces: [BUYCN_SPACE, ORBIT_SPACE, SECRET_SPACE],
      defaultModelId: 'm1',
      connectionId: 'conn-1',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-1',
      policyEpoch: alice.policyEpoch,
    });
    store.seedUsageEntry({
      tenantId: alice.tenantId,
      botId: 'bot-shared',
      actorId: alice.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-buycn',
      runId: 'run-buycn',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'm1',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-1',
      billingOwner: 'owner-1',
      inputTokens: 10,
      outputTokens: 10,
      costCents: 50,
      currency: 'CNY',
      recordedAt: '2026-12-31T02:00:00.000Z',
    });
    store.seedUsageEntry({
      tenantId: alice.tenantId,
      botId: 'bot-shared',
      actorId: alice.actorId,
      space: SECRET_SPACE,
      requestId: 'req-secret',
      runId: 'run-secret',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'm1',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-1',
      billingOwner: 'owner-1',
      inputTokens: 10,
      outputTokens: 10,
      costCents: 900,
      currency: 'CNY',
      recordedAt: '2026-12-31T02:05:00.000Z',
    });

    // Bob cannot read Alice's personal bot model or usage -> 404 NOT_FOUND.
    const bobReadPersonal = await service.getBotModel(bob, {
      botId: 'bot-alice-personal',
    });
    expect(bobReadPersonal.ok).toBe(false);
    if (!bobReadPersonal.ok) {
      expect(bobReadPersonal.httpStatus).toBe(404);
    }

    // Foreign tenant cannot read bot-shared -> 404 NOT_FOUND.
    const foreignRead = await service.getBotModel(foreign, {
      botId: 'bot-shared',
    });
    expect(foreignRead.ok).toBe(false);
    if (!foreignRead.ok) {
      expect(foreignRead.httpStatus).toBe(404);
    }

    // Bob reading bot-shared usage sees ONLY BuyCN (50 cents), NEVER Secret space (900 cents)!
    const bobUsage = await service.getBotUsage(bob, {
      botId: 'bot-shared',
      from: '2026-12-31',
      to: '2026-12-31',
    });
    expect(bobUsage.ok).toBe(true);
    if (bobUsage.ok) {
      expect(bobUsage.data.entries.map((e) => e.requestId)).toEqual(['req-buycn']);
      expect(bobUsage.data.knownCostCentsByCurrency).toEqual({ CNY: 50 });
    }

    // Prototype pollution payload rejected with 400 VALIDATION_ERROR.
    const pollutedBody = JSON.parse(
      '{"operationId":"op-proto","space":{"kind":"project","projectId":"proj-buycn"},"expectedRevision":"modelrev-1","expectedPolicyEpoch":2,"expectedModelRevision":"modelrev-1","defaultModelId":"m2","connectionId":"conn-1","budgetCents":1000,"currency":"CNY","billingOwner":"owner-1","unavailablePolicyId":"ask","__proto__":{"polluted":true}}',
    ) as unknown;
    const pollutedRes = await dispatchRoute(
      host.router,
      alice,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-shared/model',
      { body: pollutedBody },
    );
    expect(pollutedRes.ok).toBe(false);
    if (!pollutedRes.ok) {
      expect(pollutedRes.httpStatus).toBe(400);
      expect(pollutedRes.error.code).toBe('VALIDATION_ERROR');
    }

    // Transactional rollback atomicity: if onModelRevisionUpdated throws, modelRevision & operationStore roll back cleanly.
    const rollbackHost = setupModelHarness({
      onModelRevisionUpdated: async () => {
        throw new Error('simulated_hook_failure');
      },
    });
    rollbackHost.host.grantActor(alice, { allowedProjectIds: ['proj-buycn'] });
    rollbackHost.store.seedConnection({
      tenantId: alice.tenantId,
      connectionId: 'conn-1',
      label: 'Standard',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['m1', 'm2'],
      allowedBillingOwners: ['owner-1'],
      supportedCurrencies: ['CNY'],
    });
    rollbackHost.store.seedBotModel({
      botId: 'bot-rb',
      tenantId: alice.tenantId,
      ownerActorId: alice.actorId,
      space: BUYCN_SPACE,
      defaultModelId: 'm1',
      connectionId: 'conn-1',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-1',
      policyEpoch: alice.policyEpoch,
    });
    await expect(
      rollbackHost.service.patchBotModel(alice, {
        operationId: 'op-rb-1',
        space: BUYCN_SPACE,
        expectedRevision: 'modelrev-1',
        expectedPolicyEpoch: alice.policyEpoch,
        botId: 'bot-rb',
        expectedModelRevision: 'modelrev-1',
        defaultModelId: 'm2',
        connectionId: 'conn-1',
        budgetCents: 1000,
        currency: 'CNY',
        billingOwner: 'owner-1',
        unavailablePolicyId: 'ask',
      }),
    ).rejects.toThrow('simulated_hook_failure');

    const afterRb = await rollbackHost.service.getBotModel(alice, {
      botId: 'bot-rb',
    });
    expect(afterRb.ok).toBe(true);
    if (afterRb.ok) {
      expect(afterRb.data.modelRevision).toBe('modelrev-1');
      expect(afterRb.data.defaultModelId).toBe('m1');
    }
    const rbOp = await rollbackHost.host.lookupOperation(alice, 'op-rb-1');
    expect(rbOp.ok && rbOp.data.state === 'unknown').toBe(true);

    // Static audit of append-only schema.sql DDL (wb30_bot_models, wb30_usage_ledger, wb30_budget_reservations).
    const sqlPath = path.join(MODEL_SRC_DIR, 'schema.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    const strippedSql = rawSql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_bot_models\b/i);
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_usage_ledger\b/i);
    expect(strippedSql).toMatch(
      /CREATE TABLE IF NOT EXISTS wb30_budget_reservations\b/i,
    );
    expect(strippedSql).toMatch(/UNIQUE\s*\(\s*tenant_id\s*,\s*request_id\s*\)/i);
    for (const forbidden of [
      /\bDROP\b/i,
      /\bTRUNCATE\b/i,
      /\bALTER\s+TABLE\b/i,
      /\bDELETE\s+FROM\b/i,
      /\bUPDATE\s+\w+\s+SET\b/i,
    ]) {
      expect(rawSql).not.toMatch(forbidden);
      expect(strippedSql).not.toMatch(forbidden);
    }

    // Commercial build isolation: zero imports from features/** or app/** in src/wb30/model/**.
    const tsFiles = fs
      .readdirSync(MODEL_SRC_DIR)
      .filter((name) => name.endsWith('.ts'));
    expect(tsFiles.length).toBeGreaterThanOrEqual(5);
    for (const file of tsFiles) {
      const src = fs.readFileSync(path.join(MODEL_SRC_DIR, file), 'utf8');
      expect(src, `${file} must not import features/`).not.toMatch(
        /from\s+['"][^'"]*(?:@features\/|\/features\/|\.\.\/features\/)/,
      );
      expect(src, `${file} must not import app/`).not.toMatch(
        /from\s+['"][^'"]*(?:\/app\/|\.\.\/app\/)/,
      );
    }

    expect(host.executor.realModelCalls).toBe(0);
  });

  it('covers adversarial validation, stale policyEpoch, concurrent same-op reserve replay, connection compatibility, and service-level usage dedupe defense-in-depth', async () => {
    const { host, store, service } = setupModelHarness();
    const owner = makeActor({ actorId: 'owner-adv', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-strict',
      label: 'Strict Connection',
      status: 'available',
      executionChannel: 'byok',
      supportedModelIds: ['model-allowed'],
      allowedBillingOwners: ['owner-allowed'],
      supportedCurrencies: ['CNY'],
    });
    store.seedBotModel({
      botId: 'bot-adv',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      defaultModelId: 'model-allowed',
      connectionId: 'conn-strict',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-allowed',
      unavailablePolicyId: 'ask',
      policyEpoch: owner.policyEpoch,
    });

    // 1. Mismatched expectedRevision vs expectedModelRevision -> 400 VALIDATION_ERROR.
    const mismatchRevHeader = await service.patchBotModel(owner, {
      operationId: 'op-adv-mismatch-hdr',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-99',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-adv',
      expectedModelRevision: 'modelrev-1',
      defaultModelId: 'model-allowed',
      connectionId: 'conn-strict',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-allowed',
      unavailablePolicyId: 'ask',
    });
    expect(mismatchRevHeader.ok).toBe(false);
    if (!mismatchRevHeader.ok) {
      expect(mismatchRevHeader.httpStatus).toBe(400);
      expect(mismatchRevHeader.error.code).toBe('VALIDATION_ERROR');
    }

    // 2. Stale expectedPolicyEpoch -> 409 REVISION_CONFLICT.
    const staleEpoch = await service.patchBotModel(owner, {
      operationId: 'op-adv-stale-epoch',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch - 1,
      botId: 'bot-adv',
      expectedModelRevision: 'modelrev-1',
      defaultModelId: 'model-allowed',
      connectionId: 'conn-strict',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-allowed',
      unavailablePolicyId: 'ask',
    });
    expect(staleEpoch.ok).toBe(false);
    if (!staleEpoch.ok) {
      expect(staleEpoch.httpStatus).toBe(409);
      expect(staleEpoch.error.code).toBe('REVISION_CONFLICT');
    }

    // 3. Incompatible model / billingOwner / currency on connection -> 422 CAPABILITY_UNSUPPORTED.
    const badModel = await service.patchBotModel(owner, {
      operationId: 'op-adv-bad-model',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-adv',
      expectedModelRevision: 'modelrev-1',
      defaultModelId: 'model-unsupported',
      connectionId: 'conn-strict',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-allowed',
      unavailablePolicyId: 'ask',
    });
    expect(badModel.ok).toBe(false);
    if (!badModel.ok) expect(badModel.httpStatus).toBe(422);

    const badBillingOwner = await service.patchBotModel(owner, {
      operationId: 'op-adv-bad-owner',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-adv',
      expectedModelRevision: 'modelrev-1',
      defaultModelId: 'model-allowed',
      connectionId: 'conn-strict',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-unlisted',
      unavailablePolicyId: 'ask',
    });
    expect(badBillingOwner.ok).toBe(false);
    if (!badBillingOwner.ok) expect(badBillingOwner.httpStatus).toBe(422);

    const badCurrency = await service.patchBotModel(owner, {
      operationId: 'op-adv-bad-ccy',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-adv',
      expectedModelRevision: 'modelrev-1',
      defaultModelId: 'model-allowed',
      connectionId: 'conn-strict',
      budgetCents: 1000,
      currency: 'EUR',
      billingOwner: 'owner-allowed',
      unavailablePolicyId: 'ask',
    });
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) expect(badCurrency.httpStatus).toBe(422);

    // 4. Concurrent SAME-operationId budget reserve executes strictly once (no double-reserve).
    const sameOpCmd = {
      operationId: 'op-adv-same-reserve',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-adv',
      runId: 'run-adv-1',
      requestId: 'req-adv-1',
      estimatedCostCents: 400,
      currency: 'CNY',
      actualExecutionChannel: 'byok' as const,
      actualModelVersion: 'model-allowed-v1',
    };
    const [r1, r2] = await Promise.all([
      service.reserveBudget(owner, sameOpCmd),
      service.reserveBudget(owner, sameOpCmd),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      expect(r1.data.reservation.reservationId).toBe(
        r2.data.reservation.reservationId,
      );
      expect(r1.replayed || r2.replayed).toBe(true);
    }
    expect(store.getBudgetReservationCount(owner.tenantId)).toBe(1);

    // 5. Settle to verified 300 cents, then dispute/revert to null via late receipt -> reservation returns conservatively to reserved.
    const settled = await service.settleBudget(owner, {
      operationId: 'op-adv-settle-1',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-adv',
      runId: 'run-adv-1',
      requestId: 'req-adv-1',
      settlementReceiptId: 'rcpt-adv-1',
      inputTokens: 50,
      outputTokens: 50,
      totalTokens: 100,
      actualCostCents: 300,
      currency: 'CNY',
      recordedAt: '2026-12-31T03:00:00.000Z',
    });
    expect(settled.ok).toBe(true);

    const reverted = await service.reconcileLateReceipt(owner, {
      operationId: 'op-adv-revert-null',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-adv',
      runId: 'run-adv-1',
      requestId: 'req-adv-1',
      receiptId: 'rcpt-adv-disputed-2',
      costCents: null,
      currency: null,
    });
    expect(reverted.ok).toBe(true);
    if (reverted.ok) {
      expect(reverted.data.reservation?.state).toBe('reserved');
      expect(reverted.data.reservation?.settledCents).toBeNull();
      expect(reverted.data.ownerBudget?.reservedCents).toBe(400);
      expect(reverted.data.entry.costCents).toBeNull();
      expect(reverted.data.entry.costStatus).toBe('pending_verification');
    }

    // 6. Defense-in-depth deduplication in getBotUsage even if an underlying store returns duplicate requestId rows.
    const dupHost = createInMemoryWb30CoreHost();
    dupHost.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    const innerStore = new InMemoryModelStore();
    innerStore.seedConnection({
      tenantId: owner.tenantId,
      connectionId: 'conn-strict',
      label: 'Strict',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['model-allowed'],
      allowedBillingOwners: ['owner-allowed'],
      supportedCurrencies: ['CNY'],
    });
    innerStore.seedBotModel({
      botId: 'bot-dup',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      defaultModelId: 'model-allowed',
      connectionId: 'conn-strict',
      budgetCents: 1000,
      currency: 'CNY',
      billingOwner: 'owner-allowed',
      policyEpoch: owner.policyEpoch,
    });
    const baseEntry = innerStore.seedUsageEntry({
      tenantId: owner.tenantId,
      botId: 'bot-dup',
      actorId: owner.actorId,
      space: BUYCN_SPACE,
      requestId: 'req-dup-1',
      runId: 'run-dup-1',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'model-allowed',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      connectionId: 'conn-strict',
      billingOwner: 'owner-allowed',
      inputTokens: 40,
      outputTokens: 60,
      costCents: 150,
      currency: 'CNY',
      recordedAt: '2026-12-31T04:00:00.000Z',
    });
    const newerEntry = Object.freeze({
      ...baseEntry,
      costCents: 175,
      receiptRevision: 2,
      lastReceiptId: 'rcpt-dup-2',
    });
    const dupStoreProxy = {
      ...innerStore,
      getBotModel: innerStore.getBotModel.bind(innerStore),
      saveBotModel: innerStore.saveBotModel.bind(innerStore),
      getConnection: innerStore.getConnection.bind(innerStore),
      listConnections: innerStore.listConnections.bind(innerStore),
      getOwnerBudgetLimit: innerStore.getOwnerBudgetLimit.bind(innerStore),
      getBudgetReservationByRequest:
        innerStore.getBudgetReservationByRequest.bind(innerStore),
      listBudgetReservationsByOwner:
        innerStore.listBudgetReservationsByOwner.bind(innerStore),
      saveBudgetReservation: innerStore.saveBudgetReservation.bind(innerStore),
      getUsageEntryByRequest: innerStore.getUsageEntryByRequest.bind(innerStore),
      upsertUsageEntry: innerStore.upsertUsageEntry.bind(innerStore),
      getRunSnapshot: innerStore.getRunSnapshot.bind(innerStore),
      saveRunSnapshot: innerStore.saveRunSnapshot.bind(innerStore),
      listUsageEntriesForBot: async () =>
        Object.freeze([baseEntry, newerEntry, baseEntry]),
    };
    const dupService = createModelService({
      authorize: dupHost.authorizeActor,
      operationStore: dupHost.operationStore,
      auditStore: dupHost.auditStore,
      outboxStore: dupHost.outboxStore,
      clock: dupHost.clock,
      transactionRunner: dupHost.transactionRunner,
      store: dupStoreProxy,
    });
    const deduped = await dupService.getBotUsage(owner, {
      botId: 'bot-dup',
      from: '2026-12-31',
      to: '2026-12-31',
    });
    expect(deduped.ok).toBe(true);
    if (deduped.ok) {
      expect(deduped.data.entries).toHaveLength(1);
      expect(deduped.data.entries[0]?.costCents).toBe(175);
      expect(deduped.data.knownCostCentsByCurrency).toEqual({ CNY: 175 });
    }
    expect(host.executor.realModelCalls).toBe(0);
  });
});
