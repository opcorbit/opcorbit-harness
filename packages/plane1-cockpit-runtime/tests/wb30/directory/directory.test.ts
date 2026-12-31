/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A4 Directory Verification Suite:
 * 1. Full 5-lifecycle × 7-runtime F4 matrix (+ unrecognized/missing values & readonly roles)
 * 2. Pause revokes delegations & BotPolicyPort.assertCanStart blocks all 6 entry points + existing conversations
 * 3. Resume requires authorizationConfirmed: true & re-verifies authorization (old delegations stay revoked)
 * 4. Three preview modes (description | template | blank): explicit offline configGenerationRequest only, cancel = 0 persisted bots
 * 5. Same-template dual copies are independently created and independently mutated + confusable name blocking
 * 6. Structure-only copy guarantees credentials/delegations/history/grants copy counts === 0
 * 7. Strict space isolation (personal vs project A vs project B vs unauthorized project vs cross-actor/cross-tenant) + Overview partitioning
 * 8. Mandatory 7-check security/concurrency/isolation/revocation/restart suite via runWb30CoreSecurityAndConcurrencySuite
 * 9. Router dispatch, prototype-pollution defense, audit sanitization, append-only schema.sql & commercial build isolation
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Wb30RouterRegistry,
  createInMemoryWb30CoreHost,
  runWb30CoreSecurityAndConcurrencySuite,
  type BotLifecycleState,
  type BotRuntimeState,
  type Wb30ActorContext,
  type Wb30HttpMethod,
  type Wb30Result,
  type Wb30SecuritySuiteScenario,
  type Wb30Space,
} from '../../../src/wb30/core/index.ts';
import {
  BOT_LIFECYCLE_STATES,
  BOT_RUNTIME_STATES,
  InMemoryDirectoryStore,
  WB30_DIRECTORY_ROUTES,
  createDirectoryService,
  evaluateBotCapabilities,
  normalizeBotLifecycle,
  normalizeBotRuntime,
  registerDirectoryRoutes,
  type DirectoryService,
} from '../../../src/wb30/directory/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIRECTORY_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/directory');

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

function setupDirectoryHarness(options?: {
  snapshot?: string;
  onRevokeBotDelegations?: Parameters<typeof createDirectoryService>[0]['onRevokeBotDelegations'];
  verifyResumeAuthorization?: Parameters<typeof createDirectoryService>[0]['verifyResumeAuthorization'];
}) {
  const host = createInMemoryWb30CoreHost({
    initialIso: '2026-12-31T01:00:00.000Z',
    snapshot: options?.snapshot,
  });
  const store = new InMemoryDirectoryStore({ clock: host.clock });
  host.registerTransactionalSlice(store);

  const service = createDirectoryService({
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
    store,
    onRevokeBotDelegations: options?.onRevokeBotDelegations,
    verifyResumeAuthorization: options?.verifyResumeAuthorization,
  });

  registerDirectoryRoutes(host.router, service);
  return { host, store, service };
}

describe('OOH-WB1230-BE-A4 Directory Service, BotPolicyPort & F4 Closure', () => {
  it('enforces full 5-lifecycle × 7-runtime F4 matrix (+ unrecognized values & readonly roles) across policy, listBots, overview, and assertCanStart', async () => {
    const { host, store, service } = setupDirectoryHarness();
    const owner = makeActor({ actorId: 'owner-f4', role: 'owner' });
    const readonlyActor = makeActor({ actorId: 'ro-f4', role: 'readonly' });
    const reviewerActor = makeActor({ actorId: 'rev-f4', role: 'reviewer' });

    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(readonlyActor, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(reviewerActor, { allowedProjectIds: ['proj-buycn'] });

    // Confirm raw unrecognized/missing inputs NEVER fall back to 'active' or 'idle'.
    for (const bad of [
      undefined,
      null,
      '',
      'disabled',
      'archived',
      'enabled',
      '__proto__',
      'constructor',
      'prototype',
      42,
    ]) {
      expect(normalizeBotLifecycle(bad)).toBe('unknown');
      expect(normalizeBotRuntime(bad)).toBe('unknown');
    }

    const startableRuntimes = new Set<BotRuntimeState>([
      'idle',
      'running',
      'waiting_human',
    ]);

    // Seed all 5 × 7 = 35 lifecycle/runtime combinations into proj-buycn.
    const matrixBotIds: Array<{
      botId: string;
      lifecycle: BotLifecycleState;
      runtime: BotRuntimeState;
    }> = [];

    for (const lifecycle of BOT_LIFECYCLE_STATES) {
      for (const runtime of BOT_RUNTIME_STATES) {
        const botId = `bot-m-${lifecycle}-${runtime}`;
        store.seedBot({
          botId,
          tenantId: owner.tenantId,
          ownerActorId: owner.actorId,
          space: BUYCN_SPACE,
          name: `矩阵-${lifecycle}-${runtime}`,
          responsibility: `测试 ${lifecycle}/${runtime}`,
          lifecycle,
          runtime,
          policyEpoch: owner.policyEpoch,
        });
        matrixBotIds.push({ botId, lifecycle, runtime });

        // Verify pure evaluator for owner vs readonly/reviewer.
        const ownerEval = evaluateBotCapabilities({
          lifecycle,
          runtime,
          actorRole: 'owner',
        });
        const expectStart =
          lifecycle === 'active' && startableRuntimes.has(runtime);
        expect(ownerEval.lifecycle).toBe(lifecycle);
        expect(ownerEval.runtime).toBe(runtime);
        expect(ownerEval.capabilities.canStart).toBe(expectStart);
        expect(ownerEval.capabilities.canPause).toBe(lifecycle === 'active');
        expect(ownerEval.capabilities.canResume).toBe(lifecycle === 'paused');
        expect(ownerEval.capabilities.canCopy).toBe(lifecycle !== 'unknown');
        expect(ownerEval.capabilities.canEdit).toBe(
          lifecycle !== 'deactivated' && lifecycle !== 'unknown',
        );
        if (expectStart) {
          expect(ownerEval.capabilities.unavailableReason).toBeNull();
        } else {
          expect(ownerEval.capabilities.unavailableReason).toBeTruthy();
        }

        // Active + offline/blocked/error/unknown MUST stay lifecycle='active' and NEVER be mislabeled paused/deactivated.
        if (lifecycle === 'active' && !startableRuntimes.has(runtime)) {
          expect(ownerEval.lifecycle).toBe('active');
          expect(ownerEval.capabilities.canStart).toBe(false);
          expect(ownerEval.capabilities.canPause).toBe(true);
          expect(ownerEval.capabilities.canResume).toBe(false);
          expect(ownerEval.capabilities.unavailableReason).toMatch(/^runtime_/);
        }

        // Unknown lifecycle fails closed on ALL 5 capabilities.
        if (lifecycle === 'unknown') {
          expect(ownerEval.capabilities).toEqual({
            canStart: false,
            canEdit: false,
            canPause: false,
            canResume: false,
            canCopy: false,
            unavailableReason: 'lifecycle_unknown_pending_verification',
          });
        }

        // Read-only & reviewer roles get ALL 5 capabilities false on every matrix cell.
        for (const role of ['readonly', 'reviewer'] as const) {
          const roEval = evaluateBotCapabilities({
            lifecycle,
            runtime,
            actorRole: role,
          });
          expect(roEval.capabilities.canStart).toBe(false);
          expect(roEval.capabilities.canEdit).toBe(false);
          expect(roEval.capabilities.canPause).toBe(false);
          expect(roEval.capabilities.canResume).toBe(false);
          expect(roEval.capabilities.canCopy).toBe(false);
        }
      }
    }

    // Seed one bot with unrecognized raw lifecycle/runtime (simulating dirty/legacy upstream data).
    store.seedBot({
      botId: 'bot-m-dirty-raw',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '未识别脏状态',
      lifecycle: 'legacy_weird_state',
      runtime: 'mystery_runtime',
      policyEpoch: owner.policyEpoch,
    });

    // Verify GET /bots counts strictly separate active vs startable vs paused/deactivated/draft/unknown.
    const listRes = await dispatchRoute<Awaited<ReturnType<DirectoryService['listBots']>> extends Wb30Result<infer D> ? D : never>(
      host.router,
      owner,
      'GET',
      WB30_DIRECTORY_ROUTES.listBots,
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(listRes.ok).toBe(true);
    if (!listRes.ok) return;

    expect(listRes.data.items).toHaveLength(36);
    expect(listRes.data.counts).toEqual({
      active: 7,      // all 7 runtimes with lifecycle='active' (including offline/blocked/error/unknown!)
      draft: 7,
      paused: 7,      // active+offline/blocked are NOT miscounted here!
      deactivated: 7, // active+offline/blocked are NOT miscounted here!
      unknown: 8,     // 7 explicit unknown + 1 dirty raw input
      startable: 3,   // ONLY active × (idle | running | waiting_human)!
    });

    // Verify BotPolicyPort.assertCanStart matches the exact matrix across all 35 cells + dirty bot.
    for (const entry of matrixBotIds) {
      const expectedAllowed =
        entry.lifecycle === 'active' && startableRuntimes.has(entry.runtime);
      const startCheck = await service.botPolicyPort.assertCanStart(owner, {
        botId: entry.botId,
        space: BUYCN_SPACE,
      });

      if (expectedAllowed) {
        expect(startCheck.ok).toBe(true);
        if (startCheck.ok) {
          expect(startCheck.data.capabilities.canStart).toBe(true);
          expect(startCheck.data.lifecycle).toBe('active');
        }
      } else {
        expect(startCheck.ok).toBe(false);
        if (!startCheck.ok) {
          if (
            entry.lifecycle === 'paused' ||
            entry.lifecycle === 'deactivated' ||
            entry.lifecycle === 'draft'
          ) {
            expect(startCheck.httpStatus).toBe(403);
            expect(startCheck.error.code).toBe('FORBIDDEN');
          } else if (
            entry.lifecycle === 'unknown' ||
            entry.runtime === 'unknown'
          ) {
            expect(startCheck.httpStatus).toBe(423);
            expect(startCheck.error.code).toBe('LOCKED_PENDING_REVIEW');
          } else {
            // active + offline | blocked | error
            expect(startCheck.httpStatus).toBe(422);
            expect(startCheck.error.code).toBe('CAPABILITY_UNSUPPORTED');
            expect(startCheck.error.details?.lifecycle).toBe('active');
          }
        }
      }
    }

    // Readonly and reviewer actors are rejected by assertCanStart even on an active+idle bot.
    const roStart = await service.botPolicyPort.assertCanStart(readonlyActor, {
      botId: 'bot-m-active-idle',
      space: BUYCN_SPACE,
    });
    expect(roStart.ok).toBe(false);
    if (!roStart.ok) {
      expect(roStart.httpStatus).toBe(403);
      expect(roStart.error.code).toBe('READ_ONLY_ROLE');
    }

    const revStart = await service.botPolicyPort.assertCanStart(reviewerActor, {
      botId: 'bot-m-active-idle',
      space: BUYCN_SPACE,
    });
    expect(revStart.ok).toBe(false);
    if (!revStart.ok) {
      expect(revStart.httpStatus).toBe(403);
      expect(revStart.error.code).toBe('READ_ONLY_ROLE');
    }

    // Readonly listBots shows 0 startable and all capabilities false, while keeping accurate lifecycle counts!
    const roList = await service.listBots(readonlyActor, { space: BUYCN_SPACE });
    expect(roList.ok).toBe(true);
    if (roList.ok) {
      expect(roList.data.counts.active).toBe(7);
      expect(roList.data.counts.startable).toBe(0);
      expect(
        roList.data.items.every(
          (item) =>
            !item.capabilities.canStart &&
            !item.capabilities.canEdit &&
            !item.capabilities.canPause &&
            !item.capabilities.canResume &&
            !item.capabilities.canCopy,
        ),
      ).toBe(true);
    }

    // Zero real model calls and zero write side effects from GET/policy checks.
    expect(host.executor.realModelCalls).toBe(0);
    const audits = await host.auditStore.listByTenant(owner.tenantId);
    expect(audits).toHaveLength(0);
  });

  it('pauses bot, revokes delegations, blocks all 6 entry points + existing conversations, and requires explicit re-authorization on resume', async () => {
    let allowResume = false;
    let externalRevokedCalls = 0;

    const { host, store, service } = setupDirectoryHarness({
      onRevokeBotDelegations: async () => {
        externalRevokedCalls += 1;
        return 1;
      },
      verifyResumeAuthorization: async (_actor, input) => {
        if (!allowResume) {
          return {
            ok: false,
            httpStatus: 403,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: `Re-authorization denied for bot "${input.botId}".`,
              retryable: false,
            },
          };
        }
        return { ok: true, httpStatus: 200, data: undefined };
      },
    });

    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedBot({
      botId: 'bot-research',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      allowedSpaces: [PERSONAL_SPACE, BUYCN_SPACE],
      name: '研究员',
      responsibility: '核查证据与调研',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: owner.policyEpoch,
      activeDelegations: ['del-stored-1', 'del-stored-2'],
    });

    store.seedBot({
      botId: 'bot-archived',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '历史留档',
      lifecycle: 'deactivated',
      runtime: 'offline',
      policyEpoch: owner.policyEpoch,
    });

    // Before pause, assertCanStart passes with expected revision.
    const prePause = await service.botPolicyPort.assertCanStart(owner, {
      botId: 'bot-research',
      space: BUYCN_SPACE,
      expectedBotRevision: 'botrev-1',
    });
    expect(prePause.ok).toBe(true);

    // Pause with stale revision -> 409 REVISION_CONFLICT.
    const stalePause = await dispatchRoute(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-research/pause',
      {
        body: {
          operationId: 'op-pause-stale',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-999',
          expectedPolicyEpoch: owner.policyEpoch,
          reason: 'stale test',
        },
      },
    );
    expect(stalePause.ok).toBe(false);
    if (!stalePause.ok) {
      expect(stalePause.httpStatus).toBe(409);
      expect(stalePause.error.code).toBe('REVISION_CONFLICT');
      expect(stalePause.error.currentRevision).toBe('botrev-1');
    }

    // Valid pause -> revokes stored (2) + external (1) = 3 delegations.
    const pauseRes = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['pauseBot']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', '/api/plane1/ip01/wb30/bots/bot-research/pause', {
      body: {
        operationId: 'op-pause-1',
        space: BUYCN_SPACE,
        expectedRevision: 'botrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        reason: 'maintenance_window',
      },
    });
    expect(pauseRes.ok).toBe(true);
    if (!pauseRes.ok) return;
    expect(pauseRes.data.bot.lifecycle).toBe('paused');
    expect(pauseRes.data.bot.botRevision).toBe('botrev-2');
    expect(pauseRes.data.bot.capabilities.canStart).toBe(false);
    expect(pauseRes.data.bot.capabilities.canResume).toBe(true);
    expect(pauseRes.data.bot.capabilities.canPause).toBe(false);
    expect(pauseRes.data.revokedDelegations).toBe(3);
    expect(externalRevokedCalls).toBe(1);

    // Immediately verify ALL 6 entry points + existing conversation continuation are blocked by BotPolicyPort!
    const sixEntryPoints = [
      { entry: 'directory_card', space: BUYCN_SPACE },
      { entry: 'sidebar_nav', space: PERSONAL_SPACE },
      { entry: 'at_mention', space: BUYCN_SPACE },
      { entry: 'bot_profile', space: BUYCN_SPACE },
      { entry: 'direct_deep_link', space: PERSONAL_SPACE },
      { entry: 'existing_conversation_turn', space: BUYCN_SPACE },
    ] as const;

    for (const ep of sixEntryPoints) {
      const check = await service.botPolicyPort.assertCanStart(owner, {
        botId: 'bot-research',
        space: ep.space,
      });
      expect(check.ok, `Expected entry "${ep.entry}" to be blocked after pause`).toBe(false);
      if (!check.ok) {
        expect(check.httpStatus).toBe(403);
        expect(check.error.code).toBe('FORBIDDEN');
        expect(check.error.details?.unavailableReason).toBe('lifecycle_paused');
      }
    }

    // Resume without authorizationConfirmed: true -> 400 VALIDATION_ERROR.
    const unconfirmedResume = await dispatchRoute(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-research/resume',
      {
        body: {
          operationId: 'op-resume-unconfirmed',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-2',
          expectedPolicyEpoch: owner.policyEpoch,
          authorizationConfirmed: false,
        },
      },
    );
    expect(unconfirmedResume.ok).toBe(false);
    if (!unconfirmedResume.ok) {
      expect(unconfirmedResume.httpStatus).toBe(400);
      expect(unconfirmedResume.error.code).toBe('VALIDATION_ERROR');
    }

    // Resume when re-authorization hook denies -> 403 FORBIDDEN, bot remains paused!
    const deniedResume = await dispatchRoute(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-research/resume',
      {
        body: {
          operationId: 'op-resume-denied',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-2',
          expectedPolicyEpoch: owner.policyEpoch,
          authorizationConfirmed: true,
        },
      },
    );
    expect(deniedResume.ok).toBe(false);
    if (!deniedResume.ok) {
      expect(deniedResume.httpStatus).toBe(403);
      expect(deniedResume.error.code).toBe('FORBIDDEN');
    }
    const stillPaused = await service.botPolicyPort.assertCanStart(owner, {
      botId: 'bot-research',
      space: BUYCN_SPACE,
    });
    expect(stillPaused.ok).toBe(false);

    // Deactivated bot can NEVER be resumed -> 422 CAPABILITY_UNSUPPORTED.
    allowResume = true;
    const deactivatedResume = await dispatchRoute(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-archived/resume',
      {
        body: {
          operationId: 'op-resume-archived',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          authorizationConfirmed: true,
        },
      },
    );
    expect(deactivatedResume.ok).toBe(false);
    if (!deactivatedResume.ok) {
      expect(deactivatedResume.httpStatus).toBe(422);
      expect(deactivatedResume.error.code).toBe('CAPABILITY_UNSUPPORTED');
    }

    // Authorized resume succeeds -> lifecycle active, new revision, old delegations remain revoked (0).
    host.clock.advanceMs(5_000);
    const resumeRes = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['resumeBot']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', '/api/plane1/ip01/wb30/bots/bot-research/resume', {
      body: {
        operationId: 'op-resume-ok',
        space: BUYCN_SPACE,
        expectedRevision: 'botrev-2',
        expectedPolicyEpoch: owner.policyEpoch,
        authorizationConfirmed: true,
      },
    });
    expect(resumeRes.ok).toBe(true);
    if (!resumeRes.ok) return;
    expect(resumeRes.data.bot.lifecycle).toBe('active');
    expect(resumeRes.data.bot.botRevision).toBe('botrev-3');
    expect(resumeRes.data.bot.capabilities.canStart).toBe(true);
    expect(resumeRes.data.reauthorizedAt).toBe(host.clock.nowIso());

    // Stored bot has 0 active delegations (old delegations did NOT auto-resume).
    const storedAfterResume = await store.getBot(owner.tenantId, 'bot-research');
    expect(storedAfterResume?.activeDelegations).toEqual([]);

    // Now BotPolicyPort.assertCanStart allows with new revision and rejects stale revision!
    const staleStart = await service.botPolicyPort.assertCanStart(owner, {
      botId: 'bot-research',
      space: BUYCN_SPACE,
      expectedBotRevision: 'botrev-2',
    });
    expect(staleStart.ok).toBe(false);
    if (!staleStart.ok) {
      expect(staleStart.httpStatus).toBe(409);
      expect(staleStart.error.code).toBe('REVISION_CONFLICT');
    }

    const freshStart = await service.botPolicyPort.assertCanStart(owner, {
      botId: 'bot-research',
      space: BUYCN_SPACE,
      expectedBotRevision: 'botrev-3',
    });
    expect(freshStart.ok).toBe(true);
  });

  it('supports all three preview modes with zero persisted bots on cancel, records configGenerationRequest only when explicitly requested, and supports independent dual template copies', async () => {
    const { host, store, service } = setupDirectoryHarness();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    // 1. Read templates (read-only).
    const templatesRes = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['listTemplates']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'GET', WB30_DIRECTORY_ROUTES.listTemplates);
    expect(templatesRes.ok).toBe(true);
    if (!templatesRes.ok) return;
    expect(templatesRes.data.items.length).toBeGreaterThanOrEqual(2);
    const minutesTpl = templatesRes.data.items.find(
      (t) => t.templateId === 'tpl_meeting_minutes',
    );
    expect(minutesTpl).toBeDefined();

    // 2. Create previews across ALL 3 paths and cancel (do NOT call POST /bots).
    const descNoGen = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['createBotPreview']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', WB30_DIRECTORY_ROUTES.createPreview, {
      body: {
        operationId: 'op-prev-desc-nogen',
        space: BUYCN_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        mode: 'description',
        description: '整理合成周报并且标记风险事项。',
        requestOfflineConfigGeneration: false,
      },
    });
    expect(descNoGen.ok).toBe(true);
    if (descNoGen.ok) {
      expect(descNoGen.data.configGenerationRequested).toBe(false);
      expect(descNoGen.data.configGenerationRequestId).toBeNull();
    }

    const descWithGen = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['createBotPreview']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', WB30_DIRECTORY_ROUTES.createPreview, {
      body: {
        operationId: 'op-prev-desc-gen',
        space: BUYCN_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        mode: 'description',
        description: '请根据会议记录整理决定、待办、负责人与截止日期。',
        requestOfflineConfigGeneration: true,
      },
    });
    expect(descWithGen.ok).toBe(true);
    if (descWithGen.ok) {
      expect(descWithGen.data.configGenerationRequested).toBe(true);
      expect(descWithGen.data.configGenerationRequestId).toMatch(/^cfgreq_[a-f0-9]{24}$/);
      expect(descWithGen.data.config.systemPrompt.length).toBeGreaterThan(0);
    }

    const tplPreview = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['createBotPreview']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', WB30_DIRECTORY_ROUTES.createPreview, {
      body: {
        operationId: 'op-prev-tpl',
        space: BUYCN_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        mode: 'template',
        templateId: minutesTpl!.templateId,
        templateRevision: minutesTpl!.templateRevision,
        requestOfflineConfigGeneration: false,
      },
    });
    expect(tplPreview.ok).toBe(true);
    if (tplPreview.ok) {
      expect(tplPreview.data.configGenerationRequested).toBe(false);
      expect(tplPreview.data.configGenerationRequestId).toBeNull();
      expect(tplPreview.data.config.name).toBe(minutesTpl!.name);
    }

    const blankPreview = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['createBotPreview']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', WB30_DIRECTORY_ROUTES.createPreview, {
      body: {
        operationId: 'op-prev-blank',
        space: BUYCN_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        mode: 'blank',
        draft: {
          name: '取消的空白草稿',
          responsibility: '仅预览不保存',
          systemPrompt: '',
          outputFormat: '清单',
        },
        requestOfflineConfigGeneration: false,
      },
    });
    expect(blankPreview.ok).toBe(true);
    if (blankPreview.ok) {
      expect(blankPreview.data.configGenerationRequested).toBe(false);
      expect(blankPreview.data.configGenerationRequestId).toBeNull();
    }

    // Cancel all 3 paths -> ZERO persisted bots in directory!
    const afterCancel = await service.listBots(owner, { space: BUYCN_SPACE });
    expect(afterCancel.ok).toBe(true);
    if (afterCancel.ok) {
      expect(afterCancel.data.items).toHaveLength(0);
    }

    // Exactly 1 configGenerationRequest recorded (only for requestOfflineConfigGeneration: true), 0 real model calls.
    const genReqs = await service.listConfigGenerationRequests(owner);
    expect(genReqs.ok).toBe(true);
    if (genReqs.ok) {
      expect(genReqs.data).toHaveLength(1);
      expect(genReqs.data[0]?.mode).toBe('description');
    }
    expect(host.executor.realModelCalls).toBe(0);

    // 3. Create TWO independent bots from the SAME template, then modify Bot 1 independently.
    const copyA = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['createBot']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', WB30_DIRECTORY_ROUTES.createBot, {
      body: {
        operationId: 'op-create-tpl-a',
        space: BUYCN_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        previewId: tplPreview.ok ? tplPreview.data.previewId : null,
        mode: 'template',
        templateId: minutesTpl!.templateId,
        templateRevision: minutesTpl!.templateRevision,
        config: {
          name: '纪要甲',
          responsibility: '项目甲会议纪要',
          systemPrompt: '指令甲：仅整理项目甲会议记录。',
          outputFormat: '甲表格式',
        },
      },
    });
    expect(copyA.ok).toBe(true);
    if (!copyA.ok) return;
    expect(copyA.httpStatus).toBe(201);
    expect(copyA.data.bot.lifecycle).toBe('draft');
    expect(copyA.data.bot.capabilities.canStart).toBe(false);

    // Reusing an already-consumed previewId fails with 409 REVISION_CONFLICT.
    const reusePreview = await service.createBot(owner, {
      operationId: 'op-reuse-preview',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      previewId: tplPreview.ok ? tplPreview.data.previewId : null,
      mode: 'template',
      templateId: minutesTpl!.templateId,
      templateRevision: minutesTpl!.templateRevision,
      config: {
        name: '纪要重复预览',
        responsibility: '不应成功',
        systemPrompt: '指令',
        outputFormat: '格式',
      },
    });
    expect(reusePreview.ok).toBe(false);
    if (!reusePreview.ok) {
      expect(reusePreview.httpStatus).toBe(409);
      expect(reusePreview.error.code).toBe('REVISION_CONFLICT');
    }

    // Second preview + second bot from SAME template.
    const tplPreview2 = await service.createBotPreview(owner, {
      operationId: 'op-prev-tpl-2',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      mode: 'template',
      templateId: minutesTpl!.templateId,
      templateRevision: minutesTpl!.templateRevision,
      requestOfflineConfigGeneration: false,
    });
    expect(tplPreview2.ok).toBe(true);

    const copyB = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['createBot']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', WB30_DIRECTORY_ROUTES.createBot, {
      body: {
        operationId: 'op-create-tpl-b',
        space: BUYCN_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        previewId: tplPreview2.ok ? tplPreview2.data.previewId : null,
        mode: 'template',
        templateId: minutesTpl!.templateId,
        templateRevision: minutesTpl!.templateRevision,
        config: {
          name: '纪要乙',
          responsibility: '项目乙会议纪要',
          systemPrompt: '指令乙：仅整理项目乙会议记录。',
          outputFormat: '乙表格式',
        },
      },
    });
    expect(copyB.ok).toBe(true);
    if (!copyB.ok) return;
    expect(copyB.data.bot.botId).not.toBe(copyA.data.bot.botId);

    // Independently modify copyA; verify copyB stays 100% unchanged!
    const editA = await service.updateBotDraftConfig(owner, {
      operationId: 'op-edit-a',
      space: BUYCN_SPACE,
      expectedRevision: copyA.data.bot.botRevision,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: copyA.data.bot.botId,
      config: {
        systemPrompt: '指令甲（修订 v2）',
        outputFormat: '甲表格式 v2',
      },
    });
    expect(editA.ok).toBe(true);
    if (!editA.ok) return;
    expect(editA.data.bot.botRevision).toBe('botrev-2');

    const storedA = await store.getBot(owner.tenantId, copyA.data.bot.botId);
    const storedB = await store.getBot(owner.tenantId, copyB.data.bot.botId);
    expect(storedA?.systemPrompt).toBe('指令甲（修订 v2）');
    expect(storedA?.botRevision).toBe('botrev-2');
    expect(storedB?.systemPrompt).toBe('指令乙：仅整理项目乙会议记录。');
    expect(storedB?.outputFormat).toBe('乙表格式');
    expect(storedB?.botRevision).toBe('botrev-1');

    // Confusable/zero-width impersonation duplicate name blocked with 409.
    const impersonate = await service.createBot(owner, {
      operationId: 'op-impersonate',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      mode: 'blank',
      config: {
        name: '纪\u200b要甲',
        responsibility: '仿冒',
        systemPrompt: '',
        outputFormat: '格式',
      },
    });
    expect(impersonate.ok).toBe(false);
    if (!impersonate.ok) {
      expect(impersonate.httpStatus).toBe(409);
      expect(impersonate.error.code).toBe('REVISION_CONFLICT');
      expect(impersonate.error.details?.reason).toBe('duplicate_name');
    }
  });

  it('copies structure only into an independent draft bot with all 4 sensitive counts strictly 0', async () => {
    const { host, store, service } = setupDirectoryHarness();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn', 'proj-orbit'] });

    store.seedBot({
      botId: 'bot-source-rich',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '资深研究员',
      responsibility: '对比供应商方案与材料出处',
      systemPrompt: '严格区分事实、判断与信息缺口。',
      outputFormat: '结论 / 依据 / 缺口',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: owner.policyEpoch,
      credentials: ['cred-secret-api-key-1', 'cred-oauth-2'],
      activeDelegations: ['delegation-live-1', 'delegation-live-2'],
      grantIds: ['grant-read-files', 'grant-project-write'],
    });
    store.seedConversation({
      tenantId: owner.tenantId,
      actorId: owner.actorId,
      conversationId: 'conv-src-1',
      botId: 'bot-source-rich',
      space: BUYCN_SPACE,
      title: '敏感历史对话',
      updatedAt: '2026-12-31T01:00:00.000Z',
    });
    store.seedWork({
      tenantId: owner.tenantId,
      actorId: owner.actorId,
      workItemId: 'work-src-1',
      conversationId: 'conv-src-1',
      messageId: 'msg-1',
      botId: 'bot-source-rich',
      space: BUYCN_SPACE,
      title: '敏感历史工作',
      revision: 'wrev-1',
      updatedAt: '2026-12-31T01:00:00.000Z',
    });

    // Copying to unauthorized project -> 403 FORBIDDEN.
    const unauthorizedCopy = await dispatchRoute(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-source-rich/copy',
      {
        body: {
          operationId: 'op-copy-unauth',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          targetSpace: SECRET_SPACE,
          name: '越权副本',
          inheritance: 'structure_only',
        },
      },
    );
    expect(unauthorizedCopy.ok).toBe(false);
    if (!unauthorizedCopy.ok) {
      expect(unauthorizedCopy.httpStatus).toBe(403);
      expect(unauthorizedCopy.error.code).toBe('FORBIDDEN');
    }

    // Valid structure-only copy to proj-orbit.
    const copyRes = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['copyBot']>> extends Wb30Result<infer D> ? D : never
    >(host.router, owner, 'POST', '/api/plane1/ip01/wb30/bots/bot-source-rich/copy', {
      body: {
        operationId: 'op-copy-clean',
        space: BUYCN_SPACE,
        expectedRevision: 'botrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        targetSpace: ORBIT_SPACE,
        name: '资深研究员副本',
        inheritance: 'structure_only',
      },
    });
    expect(copyRes.ok).toBe(true);
    if (!copyRes.ok) return;

    expect(copyRes.httpStatus).toBe(201);
    expect(copyRes.data.bot.botId).not.toBe('bot-source-rich');
    expect(copyRes.data.bot.lifecycle).toBe('draft');
    expect(copyRes.data.bot.capabilities.canStart).toBe(false);
    expect(copyRes.data.bot.space).toEqual(ORBIT_SPACE);
    expect(copyRes.data.copiedCredentialsCount).toBe(0);
    expect(copyRes.data.copiedDelegationsCount).toBe(0);
    expect(copyRes.data.copiedHistoryCount).toBe(0);
    expect(copyRes.data.copiedGrantsCount).toBe(0);

    // Verify stored record has 0 credentials, 0 delegations, 0 grants, and identical structure.
    const copiedStored = await store.getBot(owner.tenantId, copyRes.data.bot.botId);
    expect(copiedStored).not.toBeNull();
    expect(copiedStored?.responsibility).toBe('对比供应商方案与材料出处');
    expect(copiedStored?.systemPrompt).toBe('严格区分事实、判断与信息缺口。');
    expect(copiedStored?.outputFormat).toBe('结论 / 依据 / 缺口');
    expect(copiedStored?.credentials).toEqual([]);
    expect(copiedStored?.activeDelegations).toEqual([]);
    expect(copiedStored?.grantIds).toEqual([]);
    expect(copiedStored?.copiedFromBotId).toBe('bot-source-rich');

    // Verify overview for copied bot has ZERO history (conversations & work).
    const overview = await service.getBotOverview(owner, {
      botId: copyRes.data.bot.botId,
    });
    expect(overview.ok).toBe(true);
    if (overview.ok) {
      expect(overview.data.spaces).toEqual([ORBIT_SPACE]);
      expect(overview.data.conversationsBySpace[0]?.conversations).toEqual([]);
      expect(overview.data.workBySpace[0]?.items).toEqual([]);
    }

    // Verify wb30_audit contains ZERO leaked credentials or systemPrompt text.
    const audits = await host.auditStore.listByTenant(owner.tenantId);
    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain('cred-secret-api-key-1');
    expect(serializedAudits).not.toContain('严格区分事实');
  });

  it('strictly isolates personal space vs authorized projects vs unauthorized bots and partitions overview conversations & work by Space', async () => {
    const { host, store, service } = setupDirectoryHarness();
    const alice = makeActor({ actorId: 'actor-alice', role: 'owner' });
    const bob = makeActor({ actorId: 'actor-bob', role: 'member' });
    const foreignTenant = makeActor({
      tenantId: 'tenant-other',
      actorId: 'actor-alice',
      role: 'owner',
    });

    host.grantActor(alice, { allowedProjectIds: ['proj-buycn', 'proj-orbit'] });
    host.grantActor(bob, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(foreignTenant, { allowedProjectIds: ['proj-buycn'] });

    // Multi-space bot owned by Alice: visible in personal (for Alice only), BuyCN, OpcOrbit, and secret project (unauthorized).
    store.seedBot({
      botId: 'bot-shared-research',
      tenantId: alice.tenantId,
      ownerActorId: alice.actorId,
      space: PERSONAL_SPACE,
      allowedSpaces: [PERSONAL_SPACE, BUYCN_SPACE, ORBIT_SPACE, SECRET_SPACE],
      name: '跨空间研究员',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: alice.policyEpoch,
    });
    // Purely personal bot for Alice.
    store.seedBot({
      botId: 'bot-alice-personal',
      tenantId: alice.tenantId,
      ownerActorId: alice.actorId,
      space: PERSONAL_SPACE,
      name: 'Alice 私人助手',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: alice.policyEpoch,
    });
    // Purely personal bot for Bob.
    store.seedBot({
      botId: 'bot-bob-personal',
      tenantId: bob.tenantId,
      ownerActorId: bob.actorId,
      space: PERSONAL_SPACE,
      name: 'Bob 私人助手',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: bob.policyEpoch,
    });
    // Secret project only bot (unauthorized for both Alice & Bob).
    store.seedBot({
      botId: 'bot-secret-only',
      tenantId: alice.tenantId,
      ownerActorId: 'actor-admin-secret',
      space: SECRET_SPACE,
      name: '绝密项目 Bot',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: alice.policyEpoch,
    });

    // Seed conversations & work across personal (Alice & Bob), BuyCN, OpcOrbit, and Secret.
    store.seedConversation({
      tenantId: alice.tenantId,
      actorId: alice.actorId,
      conversationId: 'conv-alice-personal',
      botId: 'bot-shared-research',
      space: PERSONAL_SPACE,
      title: '首批试用方案（个人）',
      updatedAt: '2026-12-31T01:10:00.000Z',
    });
    store.seedConversation({
      tenantId: alice.tenantId,
      actorId: bob.actorId,
      conversationId: 'conv-bob-personal',
      botId: 'bot-shared-research',
      space: PERSONAL_SPACE,
      title: 'Bob 私密对话（绝不可泄露给 Alice）',
      updatedAt: '2026-12-31T01:11:00.000Z',
    });
    store.seedConversation({
      tenantId: alice.tenantId,
      actorId: alice.actorId,
      conversationId: 'conv-buycn-1',
      botId: 'bot-shared-research',
      space: BUYCN_SPACE,
      title: 'BuyCN 渠道调研',
      updatedAt: '2026-12-31T01:12:00.000Z',
    });
    store.seedConversation({
      tenantId: alice.tenantId,
      actorId: alice.actorId,
      conversationId: 'conv-orbit-1',
      botId: 'bot-shared-research',
      space: ORBIT_SPACE,
      title: 'OpcOrbit 交互评审',
      updatedAt: '2026-12-31T01:13:00.000Z',
    });
    store.seedConversation({
      tenantId: alice.tenantId,
      actorId: 'actor-admin-secret',
      conversationId: 'conv-secret-1',
      botId: 'bot-shared-research',
      space: SECRET_SPACE,
      title: '未授权项目机密对话',
      updatedAt: '2026-12-31T01:14:00.000Z',
    });

    store.seedWork({
      tenantId: alice.tenantId,
      actorId: alice.actorId,
      workItemId: 'work-personal-1',
      conversationId: 'conv-alice-personal',
      messageId: 'm-p1',
      botId: 'bot-shared-research',
      space: PERSONAL_SPACE,
      title: '个人行动计划',
      revision: 'w-1',
      updatedAt: '2026-12-31T01:15:00.000Z',
    });
    store.seedWork({
      tenantId: alice.tenantId,
      actorId: alice.actorId,
      workItemId: 'work-buycn-1',
      conversationId: 'conv-buycn-1',
      messageId: 'm-b1',
      botId: 'bot-shared-research',
      space: BUYCN_SPACE,
      title: 'BuyCN 首批试用建议',
      revision: 'w-2',
      updatedAt: '2026-12-31T01:16:00.000Z',
    });
    store.seedWork({
      tenantId: alice.tenantId,
      actorId: 'actor-admin-secret',
      workItemId: 'work-secret-1',
      conversationId: 'conv-secret-1',
      messageId: 'm-s1',
      botId: 'bot-shared-research',
      space: SECRET_SPACE,
      title: '未授权工作项',
      revision: 'w-3',
      updatedAt: '2026-12-31T01:17:00.000Z',
    });

    // 1. Alice personal directory: sees Alice's personal bots ONLY (zero Bob, zero secret).
    const alicePersonal = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['listBots']>> extends Wb30Result<infer D> ? D : never
    >(host.router, alice, 'GET', WB30_DIRECTORY_ROUTES.listBots, {
      query: { space: 'personal' },
    });
    expect(alicePersonal.ok).toBe(true);
    if (alicePersonal.ok) {
      expect(alicePersonal.data.items.map((b) => b.botId).sort()).toEqual([
        'bot-alice-personal',
        'bot-shared-research',
      ]);
    }

    // 2. Bob personal directory: sees Bob's personal bot ONLY (zero Alice personal bots!).
    const bobPersonal = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['listBots']>> extends Wb30Result<infer D> ? D : never
    >(host.router, bob, 'GET', WB30_DIRECTORY_ROUTES.listBots, {
      query: { space: 'personal' },
    });
    expect(bobPersonal.ok).toBe(true);
    if (bobPersonal.ok) {
      expect(bobPersonal.data.items.map((b) => b.botId)).toEqual(['bot-bob-personal']);
    }

    // 3. Unauthorized project query -> 403 FORBIDDEN (zero bot leakage).
    const unauthProj = await dispatchRoute(
      host.router,
      alice,
      'GET',
      WB30_DIRECTORY_ROUTES.listBots,
      { query: { space: 'project', projectId: 'proj-secret' } },
    );
    expect(unauthProj.ok).toBe(false);
    if (!unauthProj.ok) {
      expect(unauthProj.httpStatus).toBe(403);
      expect(unauthProj.error.code).toBe('FORBIDDEN');
    }

    // 4. Reject space=personal with empty or non-empty projectId (personal must NEVER be simulated by projectId='').
    const badPersonal = await dispatchRoute(
      host.router,
      alice,
      'GET',
      WB30_DIRECTORY_ROUTES.listBots,
      { query: { space: 'personal', projectId: '' } },
    );
    expect(badPersonal.ok).toBe(false);
    if (!badPersonal.ok) {
      expect(badPersonal.httpStatus).toBe(400);
      expect(badPersonal.error.code).toBe('VALIDATION_ERROR');
    }

    // 5. Foreign tenant sees 0 bots in BuyCN.
    const foreignList = await service.listBots(foreignTenant, { space: BUYCN_SPACE });
    expect(foreignList.ok).toBe(true);
    if (foreignList.ok) {
      expect(foreignList.data.items).toHaveLength(0);
    }

    // 6. Unauthorized bot overview -> 404 NOT_FOUND (zero existence leak).
    const secretOverview = await dispatchRoute(
      host.router,
      alice,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-secret-only/overview',
    );
    expect(secretOverview.ok).toBe(false);
    if (!secretOverview.ok) {
      expect(secretOverview.httpStatus).toBe(404);
      expect(secretOverview.error.code).toBe('NOT_FOUND');
    }

    // 7. Alice's overview for bot-shared-research strictly partitions personal / BuyCN / OpcOrbit and drops secret & Bob!
    const aliceOverview = await dispatchRoute<
      Awaited<ReturnType<DirectoryService['getBotOverview']>> extends Wb30Result<infer D> ? D : never
    >(
      host.router,
      alice,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-shared-research/overview',
    );
    expect(aliceOverview.ok).toBe(true);
    if (aliceOverview.ok) {
      expect(aliceOverview.data.spaces).toEqual([
        PERSONAL_SPACE,
        BUYCN_SPACE,
        ORBIT_SPACE,
      ]);

      const personalConvs = aliceOverview.data.conversationsBySpace.find(
        (g) => g.space.kind === 'personal',
      );
      const buycnConvs = aliceOverview.data.conversationsBySpace.find(
        (g) => g.space.kind === 'project' && g.space.projectId === 'proj-buycn',
      );
      const orbitConvs = aliceOverview.data.conversationsBySpace.find(
        (g) => g.space.kind === 'project' && g.space.projectId === 'proj-orbit',
      );

      expect(personalConvs?.conversations.map((c) => c.conversationId)).toEqual([
        'conv-alice-personal',
      ]);
      expect(buycnConvs?.conversations.map((c) => c.conversationId)).toEqual([
        'conv-buycn-1',
      ]);
      expect(orbitConvs?.conversations.map((c) => c.conversationId)).toEqual([
        'conv-orbit-1',
      ]);

      // Zero leakage of Bob's personal chat or secret project chat anywhere in overview!
      const rawOverview = JSON.stringify(aliceOverview.data);
      expect(rawOverview).not.toContain('conv-bob-personal');
      expect(rawOverview).not.toContain('conv-secret-1');
      expect(rawOverview).not.toContain('work-secret-1');

      const personalWork = aliceOverview.data.workBySpace.find(
        (g) => g.space.kind === 'personal',
      );
      const buycnWork = aliceOverview.data.workBySpace.find(
        (g) => g.space.kind === 'project' && g.space.projectId === 'proj-buycn',
      );
      expect(personalWork?.items.map((w) => w.workItemId)).toEqual([
        'work-personal-1',
      ]);
      expect(buycnWork?.items.map((w) => w.workItemId)).toEqual(['work-buycn-1']);
    }

    // 8. Bob's overview for bot-shared-research ONLY includes BuyCN (NOT Alice's personal, NOT OpcOrbit, NOT Secret)!
    const bobOverview = await service.getBotOverview(bob, {
      botId: 'bot-shared-research',
    });
    expect(bobOverview.ok).toBe(true);
    if (bobOverview.ok) {
      expect(bobOverview.data.spaces).toEqual([BUYCN_SPACE]);
      expect(bobOverview.data.conversationsBySpace).toHaveLength(1);
      expect(
        bobOverview.data.conversationsBySpace[0]?.conversations.map(
          (c) => c.conversationId,
        ),
      ).toEqual(['conv-buycn-1']);
    }
  });

  it('passes all 7 mandatory security, concurrency, isolation, revocation & restart checks via runWb30CoreSecurityAndConcurrencySuite', async () => {
    const createDirectoryScenario = (
      existingSnapshot?: string,
    ): Wb30SecuritySuiteScenario => {
      const { host, store, service } = setupDirectoryHarness({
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

        store.seedBot({
          botId: 'bot-suite-target',
          tenantId: ownerActor.tenantId,
          ownerActorId: ownerActor.actorId,
          space: authorizedProjectSpace,
          name: 'Suite Target Bot',
          responsibility: 'initial',
          lifecycle: 'draft',
          runtime: 'idle',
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
          const res = await service.updateBotDraftConfig(actor, {
            ...cmd,
            botId: 'bot-suite-target',
            config: { responsibility: value },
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
              value: res.data.config.responsibility,
            }),
          };
        },

        async readCurrentState() {
          const bot = await store.getBot(ownerActor.tenantId, 'bot-suite-target');
          return Object.freeze({
            revision: bot?.botRevision ?? 'missing',
            value: bot?.responsibility ?? '',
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
          return createDirectoryScenario(host.serializeSnapshot());
        },
      };
    };

    const report = await runWb30CoreSecurityAndConcurrencySuite(
      createDirectoryScenario,
      { throwOnFailure: true },
    );

    expect(report.allPassed).toBe(true);
    expect(report.checks).toHaveLength(7);
    for (const check of report.checks) {
      expect(check.passed, `${check.name}: ${check.detail}`).toBe(true);
    }

    // Additionally verify full lifecycle snapshot restart readback (created + paused + copied + configGenReq).
    const first = setupDirectoryHarness();
    const owner = makeActor();
    first.host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    first.store.seedBot({
      botId: 'bot-restart-active',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '重启验证 Bot',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: owner.policyEpoch,
    });
    const prev = await first.service.createBotPreview(owner, {
      operationId: 'op-rst-prev',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      mode: 'description',
      description: '用于验证进程重启后可回读。',
      requestOfflineConfigGeneration: true,
    });
    expect(prev.ok).toBe(true);
    const paused = await first.service.pauseBot(owner, {
      operationId: 'op-rst-pause',
      space: BUYCN_SPACE,
      expectedRevision: 'botrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-restart-active',
      reason: 'pre_restart_pause',
    });
    expect(paused.ok).toBe(true);

    const snapshotJson = first.host.serializeSnapshot();
    const restarted = setupDirectoryHarness({ snapshot: snapshotJson });
    const listAfterRestart = await restarted.service.listBots(owner, {
      space: BUYCN_SPACE,
    });
    expect(listAfterRestart.ok).toBe(true);
    if (listAfterRestart.ok) {
      expect(listAfterRestart.data.items).toHaveLength(1);
      expect(listAfterRestart.data.items[0]?.lifecycle).toBe('paused');
      expect(listAfterRestart.data.items[0]?.botRevision).toBe('botrev-2');
    }
    const genAfterRestart = await restarted.service.listConfigGenerationRequests(owner);
    expect(genAfterRestart.ok).toBe(true);
    if (genAfterRestart.ok) {
      expect(genAfterRestart.data).toHaveLength(1);
    }
  });

  it('rejects prototype-pollution keys, validates route params, keeps schema.sql strictly append-only, and preserves commercial isolation', async () => {
    const { host } = setupDirectoryHarness();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    // Route registration count & mismatch guard.
    expect(host.router.list()).toHaveLength(8);
    const mismatchId = await dispatchRoute(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-a/pause',
      {
        body: {
          operationId: 'op-mismatch-id',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          botId: 'bot-b',
          reason: 'mismatch',
        },
      },
    );
    expect(mismatchId.ok).toBe(false);
    if (!mismatchId.ok) {
      expect(mismatchId.httpStatus).toBe(400);
      expect(mismatchId.error.code).toBe('VALIDATION_ERROR');
    }

    // Prototype pollution rejected on route body.
    const pollutedBody = JSON.parse(
      '{"operationId":"op-p","space":{"kind":"personal"},"expectedRevision":null,"expectedPolicyEpoch":2,"mode":"blank","requestOfflineConfigGeneration":false,"__proto__":{"isAdmin":true}}',
    ) as unknown;
    const pollutedRes = await dispatchRoute(
      host.router,
      owner,
      'POST',
      WB30_DIRECTORY_ROUTES.createPreview,
      { body: pollutedBody },
    );
    expect(pollutedRes.ok).toBe(false);
    if (!pollutedRes.ok) {
      expect(pollutedRes.httpStatus).toBe(400);
      expect(pollutedRes.error.code).toBe('VALIDATION_ERROR');
    }

    // Static DDL audit on directory/schema.sql: strictly append-only IF NOT EXISTS.
    const sqlPath = path.join(DIRECTORY_SRC_DIR, 'schema.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    const strippedSql = rawSql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_bots\b/i);
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_bot_templates\b/i);
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_bot_previews\b/i);
    for (const destructive of [
      /\bDROP\b/i,
      /\bTRUNCATE\b/i,
      /\bALTER\s+TABLE\b/i,
      /\bDELETE\s+FROM\b/i,
      /\bUPDATE\s+\w+\s+SET\b/i,
    ]) {
      expect(strippedSql).not.toMatch(destructive);
    }

    // Commercial build isolation: zero imports from features/** or app/**.
    const tsFiles = fs
      .readdirSync(DIRECTORY_SRC_DIR)
      .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'));
    expect(tsFiles.length).toBeGreaterThanOrEqual(5);
    for (const file of tsFiles) {
      const content = fs.readFileSync(path.join(DIRECTORY_SRC_DIR, file), 'utf8');
      expect(content).not.toMatch(/['"](?:@features\/|(?:\.\.\/)+features\/|(?:\.\.\/)+app\/)/);
    }
  });
});
