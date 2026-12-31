/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B4 Knowledge Verification Suite:
 * 1. Mandatory 7-check security, idempotency, concurrency, isolation, revocation & restart suite
 *    wired against BOTH `PATCH /bots/:id/knowledge` and `POST /bots/:id/preferences`.
 * 2. Preference candidate creation requires readable sourceRef + bot config permission, ALWAYS starts
 *    `pending`, and keeps `effectivePreferenceIds === []` (never auto-effective!).
 * 3. Explicit confirmation strictly scopes effectiveness to `(botId, BuyCN)` while `OpcOrbit`,
 *    `personal`, and other bots remain strictly empty (zero cross-project / cross-bot leakage).
 * 4. Personal space preference isolation across actors within the same tenant.
 * 5. Revocation immediately transitions to `revoked`, invalidates retrieval cache, empties
 *    `effectivePreferenceIds` & `KnowledgeRefPort` (including stale `requestedRefs`), survives
 *    snapshot restart/reopen, blocks re-confirmation, and permanently preserves `sourceRef` +
 *    `sourceVersion` provenance audit (with zero private text or secrets in `wb30_audit`).
 * 6. Library linking NEVER expands original library ACL: live ACL checks enforce read permission on
 *    every link AND every read / `KnowledgeRefPort` call, reflect dynamic ACL revocation immediately,
 *    keep space links partitioned, and reject stale library revisions.
 * 7. ThreadReadPort & BotPolicyPort adapter integration, transactional rollback atomicity,
 *    prototype-pollution defense, router dispatch, append-only schema.sql DDL audit,
 *    `realModelCalls === 0`, and commercial build isolation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Wb30RouterRegistry,
  createInMemoryWb30CoreHost,
  runWb30CoreSecurityAndConcurrencySuite,
  wb30Err,
  wb30Ok,
  type BotPolicyPort,
  type CreateBotPreferenceResult,
  type PatchBotKnowledgeResult,
  type ThreadReadPort,
  type UpdateBotPreferenceStateResult,
  type Wb30ActorContext,
  type Wb30HttpMethod,
  type Wb30Ref,
  type Wb30Result,
  type Wb30SecuritySuiteScenario,
  type Wb30Space,
} from '../../../src/wb30/core/index.ts';
import {
  InMemoryKnowledgeStore,
  WB30_KNOWLEDGE_ROUTES,
  createKnowledgeRefPort,
  createKnowledgeService,
  registerKnowledgeRoutes,
  type GetBotKnowledgeProjectionResult,
  type GetBotPreferenceAuditResult,
} from '../../../src/wb30/knowledge/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KNOWLEDGE_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/knowledge');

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

function makeRef(overrides?: Partial<Wb30Ref>): Wb30Ref {
  return Object.freeze({
    space: BUYCN_SPACE,
    botId: 'bot-researcher',
    conversationId: 'conv-buycn-1',
    messageId: 'msg-buycn-42',
    revision: 'src-v1',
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

function setupKnowledgeHarness(options?: {
  snapshot?: string;
  botPolicyPort?: BotPolicyPort;
  threadReadPort?: ThreadReadPort;
  canConfigureBot?: Parameters<typeof createKnowledgeService>[0]['canConfigureBot'];
}) {
  const host = createInMemoryWb30CoreHost({
    initialIso: '2026-12-31T01:00:00.000Z',
    snapshot: options?.snapshot,
  });
  const store = new InMemoryKnowledgeStore({ clock: host.clock });
  host.registerTransactionalSlice(store);

  const service = createKnowledgeService({
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
    store,
    botPolicyPort: options?.botPolicyPort,
    threadReadPort: options?.threadReadPort,
    canConfigureBot: options?.canConfigureBot,
  });

  registerKnowledgeRoutes(host.router, service);
  return { host, store, service };
}

describe('OOH-WB1230-BE-B4 Knowledge Links, Scoped Preferences, Revoke & KnowledgeRefPort', () => {
  it('passes all 7 mandatory security, concurrency, isolation, revocation & restart checks for PATCH knowledge and POST preferences', async () => {
    // Suite A: PATCH /bots/:id/knowledge (linking libraries)
    function createPatchScenario(existingSnapshot?: string): Wb30SecuritySuiteScenario {
      const { host, store, service } = setupKnowledgeHarness({
        snapshot: existingSnapshot,
      });

      const ownerActor = makeActor({
        tenantId: 'tenant-suite',
        actorId: 'actor-owner',
        role: 'owner',
        policyEpoch: 3,
      });
      const secondWriterActor = makeActor({
        tenantId: 'tenant-suite',
        actorId: 'actor-member',
        role: 'member',
        policyEpoch: 3,
      });
      const readOnlyActor = makeActor({
        tenantId: 'tenant-suite',
        actorId: 'actor-readonly',
        role: 'readonly',
        policyEpoch: 3,
      });
      const reviewerActor = makeActor({
        tenantId: 'tenant-suite',
        actorId: 'actor-reviewer',
        role: 'reviewer',
        policyEpoch: 3,
      });
      const foreignTenantActor = makeActor({
        tenantId: 'tenant-foreign',
        actorId: 'actor-foreign',
        role: 'owner',
        policyEpoch: 3,
      });

      if (!existingSnapshot) {
        host.grantActor(ownerActor, { allowedProjectIds: ['proj-buycn'] });
        host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-buycn'] });
        host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-buycn'] });
        host.grantActor(reviewerActor, { allowedProjectIds: ['proj-buycn'] });
        host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-buycn'] });

        store.seedBot({
          tenantId: ownerActor.tenantId,
          botId: 'bot-suite',
          ownerActorId: ownerActor.actorId,
          allowedSpaces: [BUYCN_SPACE],
          policyEpoch: ownerActor.policyEpoch,
        });
      }

      let mutations = 0;
      const counterSlice = {
        name: 'suite-patch-counter',
        captureSnapshot: () => ({ mutations }),
        restoreSnapshot: (raw: unknown) => {
          if (raw && typeof raw === 'object' && 'mutations' in raw) {
            mutations = Number((raw as { mutations: number }).mutations);
          }
        },
      };
      host.registerTransactionalSlice(counterSlice);

      return {
        ownerActor,
        secondWriterActor,
        readOnlyActor,
        reviewerActor,
        foreignTenantActor,
        authorizedProjectSpace: BUYCN_SPACE,
        unauthorizedProjectSpace: SECRET_SPACE,

        async write({ actor, cmd, value }) {
          const libId = `lib-${value.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
          // Ensure library exists for the owner tenant in the authorized space so valid writes succeed.
          if (
            actor.tenantId === ownerActor.tenantId &&
            cmd.space.kind === 'project' &&
            cmd.space.projectId === 'proj-buycn'
          ) {
            const existingAcl = store.snapshotLibraryAcl(actor.tenantId, libId);
            if (!existingAcl) {
              store.seedLibrary({
                tenantId: actor.tenantId,
                libraryId: libId,
                revision: 'librev-1',
                scope: BUYCN_SPACE,
                label: value,
                ownerActorId: ownerActor.actorId,
              });
            }
          }
          const botBefore = await store.getBot(ownerActor.tenantId, 'bot-suite');
          const beforeRev = botBefore?.knowledgeRevision ?? 'kbrev-1';

          const res = await service.patchBotKnowledge(actor, {
            ...cmd,
            botId: 'bot-suite',
            expectedKnowledgeRevision: cmd.expectedRevision ?? beforeRev,
            libraryRefs: [
              {
                libraryId: libId,
                revision: 'librev-1',
                scope: cmd.space,
                label: value,
              },
            ],
          });
          if (!res.ok) return res;
          if (!res.replayed) {
            mutations += 1;
          }
          return wb30Ok(
            Object.freeze({ receipt: res.data.receipt, value }),
            res.httpStatus,
            res.replayed,
          );
        },

        async readCurrentState() {
          const res = await service.getBotKnowledge(ownerActor, {
            botId: 'bot-suite',
            space: BUYCN_SPACE,
          });
          if (!res.ok) {
            throw new Error(`readCurrentState failed: ${res.error.message}`);
          }
          return Object.freeze({
            revision: res.data.knowledgeRevision,
            value: res.data.libraries[0]?.label ?? 'initial',
          });
        },

        getMutationCount() {
          return mutations;
        },

        lookupOperation(actor, operationId) {
          return host.lookupOperation(actor, operationId);
        },

        revokeActor(tenantId, actorId) {
          host.revokeActor(tenantId, actorId);
        },

        async restartFromSnapshot() {
          return createPatchScenario(host.serializeSnapshot());
        },
      };
    }

    const patchReport = await runWb30CoreSecurityAndConcurrencySuite(
      () => createPatchScenario(),
      { throwOnFailure: true },
    );
    expect(patchReport.allPassed).toBe(true);
    expect(patchReport.checks).toHaveLength(7);

    // Suite B: POST /bots/:id/preferences (creating pending preference candidates)
    function createPreferenceScenario(
      existingSnapshot?: string,
    ): Wb30SecuritySuiteScenario {
      const { host, store, service } = setupKnowledgeHarness({
        snapshot: existingSnapshot,
      });

      const ownerActor = makeActor({
        tenantId: 'tenant-pref-suite',
        actorId: 'actor-owner',
        role: 'owner',
        policyEpoch: 4,
      });
      const secondWriterActor = makeActor({
        tenantId: 'tenant-pref-suite',
        actorId: 'actor-member',
        role: 'member',
        policyEpoch: 4,
      });
      const readOnlyActor = makeActor({
        tenantId: 'tenant-pref-suite',
        actorId: 'actor-readonly',
        role: 'readonly',
        policyEpoch: 4,
      });
      const reviewerActor = makeActor({
        tenantId: 'tenant-pref-suite',
        actorId: 'actor-reviewer',
        role: 'reviewer',
        policyEpoch: 4,
      });
      const foreignTenantActor = makeActor({
        tenantId: 'tenant-foreign',
        actorId: 'actor-foreign',
        role: 'owner',
        policyEpoch: 4,
      });

      const sourceRef = makeRef({
        space: BUYCN_SPACE,
        botId: 'bot-pref-suite',
        conversationId: 'conv-suite-1',
        messageId: 'msg-suite-1',
        revision: 'src-v1',
      });

      if (!existingSnapshot) {
        host.grantActor(ownerActor, { allowedProjectIds: ['proj-buycn'] });
        host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-buycn'] });
        host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-buycn'] });
        host.grantActor(reviewerActor, { allowedProjectIds: ['proj-buycn'] });
        host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-buycn'] });

        store.seedBot({
          tenantId: ownerActor.tenantId,
          botId: 'bot-pref-suite',
          ownerActorId: ownerActor.actorId,
          allowedSpaces: [BUYCN_SPACE],
          policyEpoch: ownerActor.policyEpoch,
        });
        store.seedSource({
          tenantId: ownerActor.tenantId,
          ref: sourceRef,
          sourceVersion: 'src-v1',
          title: '渠道调研讨论',
          ownerActorId: ownerActor.actorId,
        });
      }

      let mutations = 0;
      let latestExcerpt = 'initial';
      host.registerTransactionalSlice({
        name: 'suite-pref-counter',
        captureSnapshot: () => ({ mutations, latestExcerpt }),
        restoreSnapshot: (raw: unknown) => {
          if (raw && typeof raw === 'object') {
            const r = raw as { mutations: number; latestExcerpt: string };
            mutations = r.mutations;
            latestExcerpt = r.latestExcerpt;
          }
        },
      });

      return {
        ownerActor,
        secondWriterActor,
        readOnlyActor,
        reviewerActor,
        foreignTenantActor,
        authorizedProjectSpace: BUYCN_SPACE,
        unauthorizedProjectSpace: SECRET_SPACE,

        async write({ actor, cmd, value }) {
          const botBefore = await store.getBot(
            ownerActor.tenantId,
            'bot-pref-suite',
          );
          const beforeRev = botBefore?.knowledgeRevision ?? 'kbrev-1';
          const res = await service.createPreference(actor, {
            ...cmd,
            botId: 'bot-pref-suite',
            expectedKnowledgeRevision: cmd.expectedRevision ?? beforeRev,
            sourceRef: { ...sourceRef, space: cmd.space },
            sourceVersion: 'src-v1',
            excerpt: value,
          });
          if (!res.ok) return res;
          if (!res.replayed) {
            mutations += 1;
            latestExcerpt = value;
          }
          return wb30Ok(
            Object.freeze({ receipt: res.data.receipt, value }),
            res.httpStatus,
            res.replayed,
          );
        },

        async readCurrentState() {
          const res = await service.getBotKnowledge(ownerActor, {
            botId: 'bot-pref-suite',
            space: BUYCN_SPACE,
          });
          if (!res.ok) {
            throw new Error(`readCurrentState failed: ${res.error.message}`);
          }
          return Object.freeze({
            revision: res.data.knowledgeRevision,
            value: latestExcerpt,
          });
        },

        getMutationCount() {
          return mutations;
        },

        lookupOperation(actor, operationId) {
          return host.lookupOperation(actor, operationId);
        },

        revokeActor(tenantId, actorId) {
          host.revokeActor(tenantId, actorId);
        },

        async restartFromSnapshot() {
          return createPreferenceScenario(host.serializeSnapshot());
        },
      };
    }

    const prefReport = await runWb30CoreSecurityAndConcurrencySuite(
      () => createPreferenceScenario(),
      { throwOnFailure: true },
    );
    expect(prefReport.allPassed).toBe(true);
    expect(prefReport.checks).toHaveLength(7);
  });

  it('enforces readable source + config permission for pending candidates, keeps effectivePreferenceIds=[] before confirm, and isolates BuyCN single-bot confirmation from OpcOrbit and other bots', async () => {
    const { host, store, service } = setupKnowledgeHarness();
    const owner = makeActor({ actorId: 'actor-owner', role: 'owner' });
    const nonConfigMember = makeActor({
      actorId: 'actor-member-no-config',
      role: 'member',
    });

    host.grantActor(owner, { allowedProjectIds: ['proj-buycn', 'proj-orbit'] });
    host.grantActor(nonConfigMember, {
      allowedProjectIds: ['proj-buycn', 'proj-orbit'],
    });

    // Bot A (researcher): only `actor-owner` holds configuration permission; assigned to personal, BuyCN, OpcOrbit.
    store.seedBot({
      tenantId: owner.tenantId,
      botId: 'bot-researcher',
      ownerActorId: owner.actorId,
      allowedSpaces: [PERSONAL_SPACE, BUYCN_SPACE, ORBIT_SPACE],
      configActorIds: [owner.actorId],
      policyEpoch: owner.policyEpoch,
    });

    // Bot B (analyst): also in BuyCN and OpcOrbit, MUST NEVER receive Bot A's preferences!
    store.seedBot({
      tenantId: owner.tenantId,
      botId: 'bot-analyst',
      ownerActorId: owner.actorId,
      allowedSpaces: [PERSONAL_SPACE, BUYCN_SPACE, ORBIT_SPACE],
      policyEpoch: owner.policyEpoch,
    });

    const buycnRef = makeRef({
      space: BUYCN_SPACE,
      botId: 'bot-researcher',
      conversationId: 'conv-buycn-report',
      messageId: 'msg-buycn-101',
      revision: 'src-v1',
    });
    const unreadableRef = makeRef({
      space: BUYCN_SPACE,
      botId: 'bot-researcher',
      conversationId: 'conv-buycn-private',
      messageId: 'msg-denied-202',
      revision: 'src-v1',
    });
    const otherBotRef = makeRef({
      space: BUYCN_SPACE,
      botId: 'bot-analyst',
      conversationId: 'conv-analyst-1',
      messageId: 'msg-analyst-1',
      revision: 'src-v1',
    });

    store.seedSource({
      tenantId: owner.tenantId,
      ref: buycnRef,
      sourceVersion: 'src-v1',
      title: 'BuyCN 渠道调研报告',
      ownerActorId: owner.actorId,
    });
    store.seedSource({
      tenantId: owner.tenantId,
      ref: unreadableRef,
      sourceVersion: 'src-v1',
      title: '受限私密记录',
      ownerActorId: 'actor-other',
      allowedActorIds: ['actor-other'],
    });
    store.seedSource({
      tenantId: owner.tenantId,
      ref: otherBotRef,
      sourceVersion: 'src-v1',
      title: '分析师对话',
      ownerActorId: owner.actorId,
    });

    // 1. Actor WITHOUT bot configuration permission cannot create candidate even when source is readable.
    const noConfigRes = await dispatchRoute<CreateBotPreferenceResult>(
      host.router,
      nonConfigMember,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-researcher/preferences',
      {
        body: {
          operationId: 'op-pref-no-config',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: nonConfigMember.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          sourceRef: buycnRef,
          sourceVersion: 'src-v1',
          excerpt: '先讲结论再列依据',
        },
      },
    );
    expect(noConfigRes.ok).toBe(false);
    if (!noConfigRes.ok) {
      expect(noConfigRes.httpStatus).toBe(403);
      expect(noConfigRes.error.code).toBe('FORBIDDEN');
    }

    // 2. Unreadable source (ACL denied) is rejected with 403 FORBIDDEN.
    const unreadableRes = await dispatchRoute<CreateBotPreferenceResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-researcher/preferences',
      {
        body: {
          operationId: 'op-pref-unreadable',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          sourceRef: unreadableRef,
          sourceVersion: 'src-v1',
          excerpt: '越权引用内容',
        },
      },
    );
    expect(unreadableRes.ok).toBe(false);
    if (!unreadableRes.ok) {
      expect(unreadableRes.httpStatus).toBe(403);
      expect(unreadableRes.error.code).toBe('FORBIDDEN');
    }

    // 3. Source belonging to another bot is rejected with 403 FORBIDDEN.
    const crossBotSourceRes = await dispatchRoute<CreateBotPreferenceResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-researcher/preferences',
      {
        body: {
          operationId: 'op-pref-cross-bot-src',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          sourceRef: otherBotRef,
          sourceVersion: 'src-v1',
          excerpt: '盗用其他 Bot 引用',
        },
      },
    );
    expect(crossBotSourceRes.ok).toBe(false);
    if (!crossBotSourceRes.ok) {
      expect(crossBotSourceRes.httpStatus).toBe(403);
    }

    // 4. Missing source is rejected with 404 NOT_FOUND.
    const missingSourceRes = await dispatchRoute<CreateBotPreferenceResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-researcher/preferences',
      {
        body: {
          operationId: 'op-pref-missing-src',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          sourceRef: makeRef({ messageId: 'msg-does-not-exist' }),
          sourceVersion: 'src-v1',
          excerpt: '不存在的来源',
        },
      },
    );
    expect(missingSourceRes.ok).toBe(false);
    if (!missingSourceRes.ok) {
      expect(missingSourceRes.httpStatus).toBe(404);
      expect(missingSourceRes.error.code).toBe('NOT_FOUND');
    }

    // 5. Valid readable source + configurable owner creates `pending` candidate.
    // First confirm smuggling `state: 'confirmed'` into POST /preferences is strictly rejected with 400!
    const smuggledStateRes = await dispatchRoute<CreateBotPreferenceResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-researcher/preferences',
      {
        body: {
          operationId: 'op-pref-smuggle-state',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          sourceRef: buycnRef,
          sourceVersion: 'src-v1',
          excerpt: '尝试偷渡已确认状态',
          state: 'confirmed',
        },
      },
    );
    expect(smuggledStateRes.ok).toBe(false);
    if (!smuggledStateRes.ok) {
      expect(smuggledStateRes.httpStatus).toBe(400);
      expect(smuggledStateRes.error.code).toBe('VALIDATION_ERROR');
    }

    const createRes = await dispatchRoute<CreateBotPreferenceResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-researcher/preferences',
      {
        body: {
          operationId: 'op-pref-create-buycn-1',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          sourceRef: buycnRef,
          sourceVersion: 'src-v1',
          excerpt: '汇报时先给三行结论，再附原始表格出处',
        },
      },
    );
    expect(createRes.ok).toBe(true);
    if (!createRes.ok) return;
    expect(createRes.httpStatus).toBe(201);
    expect(createRes.data.knowledgeRevision).toBe('kbrev-2');
    expect(createRes.data.preference.state).toBe('pending');
    expect(createRes.data.preference.revision).toBe('prefrev-1');
    expect(createRes.data.preference.sourceRef).toEqual(buycnRef);
    expect(createRes.data.preference.sourceVersion).toBe('src-v1');
    const prefId = createRes.data.preference.preferenceId;

    // 6. BEFORE confirmation: `effectivePreferenceIds` MUST be strictly `[]` and KnowledgeRefPort returns `[]`!
    const beforeConfirmGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(beforeConfirmGet.ok).toBe(true);
    if (beforeConfirmGet.ok) {
      expect(beforeConfirmGet.data.knowledgeRevision).toBe('kbrev-2');
      expect(beforeConfirmGet.data.preferences).toHaveLength(1);
      expect(beforeConfirmGet.data.preferences[0]?.state).toBe('pending');
      expect(beforeConfirmGet.data.effectivePreferenceIds).toEqual([]);
    }

    const knowledgeRefPort = createKnowledgeRefPort(service);
    const beforeConfirmPort = await knowledgeRefPort.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(beforeConfirmPort.ok).toBe(true);
    if (beforeConfirmPort.ok) {
      expect(beforeConfirmPort.data).toEqual([]);
    }
    // Even passing the pending preference explicitly in requestedRefs MUST return `[]`!
    const beforeConfirmExplicit = await knowledgeRefPort.listConfirmedKnowledge(
      owner,
      {
        botId: 'bot-researcher',
        space: BUYCN_SPACE,
        requestedRefs: [
          { knowledgeId: prefId, revision: 'prefrev-1', scope: BUYCN_SPACE },
        ],
      },
    );
    expect(beforeConfirmExplicit.ok).toBe(true);
    if (beforeConfirmExplicit.ok) {
      expect(beforeConfirmExplicit.data).toEqual([]);
    }

    // 7. Cross-project confirmation attempt (BuyCN candidate -> OpcOrbit) MUST be rejected with 403!
    const crossSpaceConfirm = await dispatchRoute<UpdateBotPreferenceStateResult>(
      host.router,
      owner,
      'POST',
      `/api/plane1/ip01/wb30/bots/bot-researcher/preferences/${prefId}/confirm`,
      {
        body: {
          operationId: 'op-pref-confirm-wrong-space',
          space: ORBIT_SPACE,
          expectedRevision: 'kbrev-2',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-2',
          scope: ORBIT_SPACE,
        },
      },
    );
    expect(crossSpaceConfirm.ok).toBe(false);
    if (!crossSpaceConfirm.ok) {
      expect(crossSpaceConfirm.httpStatus).toBe(403);
      expect(crossSpaceConfirm.error.code).toBe('FORBIDDEN');
    }

    // 8. Explicitly confirm for `(bot-researcher, BuyCN)` ONLY.
    host.clock.advanceMs(5_000);
    const confirmRes = await dispatchRoute<UpdateBotPreferenceStateResult>(
      host.router,
      owner,
      'POST',
      `/api/plane1/ip01/wb30/bots/bot-researcher/preferences/${prefId}/confirm`,
      {
        body: {
          operationId: 'op-pref-confirm-buycn',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-2',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-2',
          scope: BUYCN_SPACE,
        },
      },
    );
    expect(confirmRes.ok).toBe(true);
    if (!confirmRes.ok) return;
    expect(confirmRes.data.knowledgeRevision).toBe('kbrev-3');
    expect(confirmRes.data.preference.state).toBe('confirmed');
    expect(confirmRes.data.preference.revision).toBe('prefrev-2');
    expect(confirmRes.data.preference.scope).toEqual(BUYCN_SPACE);

    // 9. Verify exact single-bot single-project effectiveness & strict zero leakage everywhere else!
    // (a) Target `(bot-researcher, BuyCN)` => EFFECTIVE!
    const buycnGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(buycnGet.ok).toBe(true);
    if (buycnGet.ok) {
      expect(buycnGet.data.effectivePreferenceIds).toEqual([prefId]);
    }
    const buycnPort = await knowledgeRefPort.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(buycnPort.ok).toBe(true);
    if (buycnPort.ok) {
      expect(buycnPort.data).toHaveLength(1);
      expect(buycnPort.data[0]).toMatchObject({
        knowledgeId: prefId,
        kind: 'preference',
        revision: 'prefrev-2',
        scope: BUYCN_SPACE,
        excerpt: '汇报时先给三行结论，再附原始表格出处',
        sourceRef: buycnRef,
      });
    }

    // (b) Same bot, different project `(bot-researcher, OpcOrbit)` => STRICTLY EMPTY!
    const orbitGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      { query: { space: 'project', projectId: 'proj-orbit' } },
    );
    expect(orbitGet.ok).toBe(true);
    if (orbitGet.ok) {
      expect(orbitGet.data.preferences).toEqual([]);
      expect(orbitGet.data.effectivePreferenceIds).toEqual([]);
    }
    const orbitPort = await knowledgeRefPort.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: ORBIT_SPACE,
    });
    expect(orbitPort.ok).toBe(true);
    if (orbitPort.ok) {
      expect(orbitPort.data).toEqual([]);
    }

    // (c) Same bot, personal space `(bot-researcher, personal)` => STRICTLY EMPTY!
    const personalGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      { query: { space: 'personal' } },
    );
    expect(personalGet.ok).toBe(true);
    if (personalGet.ok) {
      expect(personalGet.data.preferences).toEqual([]);
      expect(personalGet.data.effectivePreferenceIds).toEqual([]);
    }
    const personalPort = await knowledgeRefPort.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: PERSONAL_SPACE,
    });
    expect(personalPort.ok).toBe(true);
    if (personalPort.ok) {
      expect(personalPort.data).toEqual([]);
    }

    // (d) Different bot, same project `(bot-analyst, BuyCN)` => STRICTLY EMPTY!
    const otherBotGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-analyst/knowledge',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(otherBotGet.ok).toBe(true);
    if (otherBotGet.ok) {
      expect(otherBotGet.data.preferences).toEqual([]);
      expect(otherBotGet.data.effectivePreferenceIds).toEqual([]);
    }
    const otherBotPort = await knowledgeRefPort.listConfirmedKnowledge(owner, {
      botId: 'bot-analyst',
      space: BUYCN_SPACE,
    });
    expect(otherBotPort.ok).toBe(true);
    if (otherBotPort.ok) {
      expect(otherBotPort.data).toEqual([]);
    }

    // (e) Passing BuyCN prefId in requestedRefs for OpcOrbit or bot-analyst MUST return `[]`!
    const spoofedOrbitPort = await knowledgeRefPort.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: ORBIT_SPACE,
      requestedRefs: [
        { knowledgeId: prefId, revision: 'prefrev-2', scope: BUYCN_SPACE },
        { knowledgeId: prefId, revision: 'prefrev-2', scope: ORBIT_SPACE },
      ],
    });
    expect(spoofedOrbitPort.ok).toBe(true);
    if (spoofedOrbitPort.ok) {
      expect(spoofedOrbitPort.data).toEqual([]);
    }
    const spoofedOtherBotPort = await knowledgeRefPort.listConfirmedKnowledge(
      owner,
      {
        botId: 'bot-analyst',
        space: BUYCN_SPACE,
        requestedRefs: [
          { knowledgeId: prefId, revision: 'prefrev-2', scope: BUYCN_SPACE },
        ],
      },
    );
    expect(spoofedOtherBotPort.ok).toBe(true);
    if (spoofedOtherBotPort.ok) {
      expect(spoofedOtherBotPort.data).toEqual([]);
    }

    expect(host.executor.realModelCalls).toBe(0);
  });

  it('revokes confirmed preference with immediate cache/retrieval invalidation, persists empty effective set across restart/reopen, preserves sourceRef/sourceVersion audit, and sanitizes wb30_audit', async () => {
    const { host, store, service } = setupKnowledgeHarness();
    const owner = makeActor({ actorId: 'actor-owner', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedBot({
      tenantId: owner.tenantId,
      botId: 'bot-researcher',
      ownerActorId: owner.actorId,
      allowedSpaces: [BUYCN_SPACE],
      policyEpoch: owner.policyEpoch,
    });

    const sourceRef = makeRef({
      space: BUYCN_SPACE,
      botId: 'bot-researcher',
      conversationId: 'conv-buycn-audit',
      messageId: 'msg-source-888',
      revision: 'src-v7',
    });
    store.seedSource({
      tenantId: owner.tenantId,
      ref: sourceRef,
      sourceVersion: 'src-v7',
      title: '供应商报价核对',
      ownerActorId: owner.actorId,
    });

    // Create -> Confirm
    const created = await dispatchRoute<CreateBotPreferenceResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-researcher/preferences',
      {
        body: {
          operationId: 'op-rev-create',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          sourceRef,
          sourceVersion: 'src-v7',
          excerpt: '对比报价时必须标注含税与不含税口径（机密示例原文）',
        },
      },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const prefId = created.data.preference.preferenceId;

    host.clock.advanceMs(10_000);
    const confirmed = await dispatchRoute<UpdateBotPreferenceStateResult>(
      host.router,
      owner,
      'POST',
      `/api/plane1/ip01/wb30/bots/bot-researcher/preferences/${prefId}/confirm`,
      {
        body: {
          operationId: 'op-rev-confirm',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-2',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-2',
          scope: BUYCN_SPACE,
        },
      },
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    // Warm retrieval cache with two reads (1 miss + 1 hit)
    const firstRead = await service.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    const secondRead = await service.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(firstRead.ok && firstRead.data).toHaveLength(1);
    expect(secondRead.ok && secondRead.data).toHaveLength(1);
    const statsBeforeRevoke = service.getCacheStats();
    expect(statsBeforeRevoke.hits).toBeGreaterThanOrEqual(1);
    expect(statsBeforeRevoke.entries).toBeGreaterThanOrEqual(1);

    // Even if original source later becomes unavailable, revocation MUST still succeed!
    store.updateSourceAccess(owner.tenantId, sourceRef, { available: false });

    // Revoke (also verifies route accepts Wb30Cmd when `scope` defaults from `space`)
    host.clock.advanceMs(10_000);
    const revoked = await dispatchRoute<UpdateBotPreferenceStateResult>(
      host.router,
      owner,
      'POST',
      `/api/plane1/ip01/wb30/bots/bot-researcher/preferences/${prefId}/revoke`,
      {
        body: {
          operationId: 'op-rev-revoke',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-3',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-3',
        },
      },
    );
    expect(revoked.ok).toBe(true);
    if (!revoked.ok) return;
    expect(revoked.data.knowledgeRevision).toBe('kbrev-4');
    expect(revoked.data.preference.state).toBe('revoked');
    expect(revoked.data.preference.revision).toBe('prefrev-3');
    expect(revoked.data.preference.sourceRef).toEqual(sourceRef);
    expect(revoked.data.preference.sourceVersion).toBe('src-v7');

    // Cache MUST be invalidated immediately!
    const statsAfterRevoke = service.getCacheStats();
    expect(statsAfterRevoke.invalidations).toBeGreaterThan(
      statsBeforeRevoke.invalidations,
    );

    // Subsequent KnowledgeRefPort retrieval MUST immediately return empty (both bare and with stale requestedRefs)!
    const portAfterRevoke = await service.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(portAfterRevoke.ok).toBe(true);
    if (portAfterRevoke.ok) {
      expect(portAfterRevoke.data).toEqual([]);
    }
    const staleRefLookup = await service.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
      requestedRefs: [
        { knowledgeId: prefId, revision: 'prefrev-2', scope: BUYCN_SPACE },
        { knowledgeId: prefId, revision: 'prefrev-3', scope: BUYCN_SPACE },
      ],
    });
    expect(staleRefLookup.ok).toBe(true);
    if (staleRefLookup.ok) {
      expect(staleRefLookup.data).toEqual([]);
    }

    // Attempting to re-confirm a revoked preference MUST fail with 422 CAPABILITY_UNSUPPORTED!
    const resurrectRes = await dispatchRoute<UpdateBotPreferenceStateResult>(
      host.router,
      owner,
      'POST',
      `/api/plane1/ip01/wb30/bots/bot-researcher/preferences/${prefId}/confirm`,
      {
        body: {
          operationId: 'op-rev-resurrect',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-4',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-4',
          scope: BUYCN_SPACE,
        },
      },
    );
    expect(resurrectRes.ok).toBe(false);
    if (!resurrectRes.ok) {
      expect(resurrectRes.httpStatus).toBe(422);
      expect(resurrectRes.error.code).toBe('CAPABILITY_UNSUPPORTED');
    }

    // Simulate process restart / reopen from serialized snapshot!
    const restarted = setupKnowledgeHarness({ snapshot: host.serializeSnapshot() });

    const reopenedGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      restarted.host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(reopenedGet.ok).toBe(true);
    if (reopenedGet.ok) {
      expect(reopenedGet.data.knowledgeRevision).toBe('kbrev-4');
      expect(reopenedGet.data.effectivePreferenceIds).toEqual([]);
      expect(reopenedGet.data.preferences).toHaveLength(1);
      expect(reopenedGet.data.preferences[0]).toMatchObject({
        preferenceId: prefId,
        state: 'revoked',
        revision: 'prefrev-3',
        sourceRef,
        sourceVersion: 'src-v7',
      });
    }

    const reopenedPort = await restarted.service.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(reopenedPort.ok).toBe(true);
    if (reopenedPort.ok) {
      expect(reopenedPort.data).toEqual([]);
    }

    // Permanent provenance audit trail MUST preserve sourceRef & sourceVersion across all 3 transitions!
    const auditRes = await dispatchRoute<GetBotPreferenceAuditResult>(
      restarted.host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge/audit',
      {
        query: {
          space: 'project',
          projectId: 'proj-buycn',
          preferenceId: prefId,
        },
      },
    );
    expect(auditRes.ok).toBe(true);
    if (auditRes.ok) {
      expect(auditRes.data.entries).toHaveLength(3);
      expect(auditRes.data.entries.map((e) => e.action)).toEqual([
        'created',
        'confirmed',
        'revoked',
      ]);
      expect(auditRes.data.entries.map((e) => e.toState)).toEqual([
        'pending',
        'confirmed',
        'revoked',
      ]);
      for (const entry of auditRes.data.entries) {
        expect(entry.sourceRef).toEqual(sourceRef);
        expect(entry.sourceVersion).toBe('src-v7');
      }
      expect(auditRes.data.entries[2]?.fromState).toBe('confirmed');
      expect(auditRes.data.entries[2]?.preferenceRevision).toBe('prefrev-3');
    }

    // Core `wb30_audit` MUST store sanitized metadata only (zero excerpt text or secrets)!
    const coreAudits = await restarted.host.auditStore.listByTenant(owner.tenantId);
    const serializedAudits = JSON.stringify(coreAudits);
    expect(serializedAudits).not.toContain('机密示例原文');
    expect(serializedAudits).toContain('msg-source-888');
    expect(serializedAudits).toContain('src-v7');
  });

  it('guarantees library linking NEVER expands original library ACL, re-verifies ACL on every link and read, and partitions links per space', async () => {
    const { host, store, service } = setupKnowledgeHarness();
    const owner = makeActor({ actorId: 'actor-owner', role: 'owner' });
    const member = makeActor({ actorId: 'actor-member', role: 'member' });

    host.grantActor(owner, { allowedProjectIds: ['proj-buycn', 'proj-orbit'] });
    host.grantActor(member, { allowedProjectIds: ['proj-buycn', 'proj-orbit'] });

    store.seedBot({
      tenantId: owner.tenantId,
      botId: 'bot-researcher',
      ownerActorId: owner.actorId,
      allowedSpaces: [PERSONAL_SPACE, BUYCN_SPACE, ORBIT_SPACE],
      policyEpoch: owner.policyEpoch,
    });

    // Library 1: Shared across all BuyCN members.
    store.seedLibrary({
      tenantId: owner.tenantId,
      libraryId: 'lib-buycn-shared',
      revision: 'librev-1',
      scope: BUYCN_SPACE,
      label: 'BuyCN 公共渠道手册',
      excerpt: '渠道分类标准',
      ownerActorId: owner.actorId,
      allowedActorIds: null,
    });

    // Library 2: Restricted to `actor-owner` ONLY inside BuyCN (`actor-member` is NOT allowed!).
    store.seedLibrary({
      tenantId: owner.tenantId,
      libraryId: 'lib-buycn-restricted',
      revision: 'librev-2',
      scope: BUYCN_SPACE,
      label: 'BuyCN 高管底价表',
      excerpt: '仅限 owner 查阅的底价策略',
      ownerActorId: owner.actorId,
      allowedActorIds: [owner.actorId],
    });

    // Library 3: Personal library owned by `actor-owner`.
    store.seedLibrary({
      tenantId: owner.tenantId,
      libraryId: 'lib-personal-notes',
      revision: 'librev-1',
      scope: PERSONAL_SPACE,
      label: '个人调研方法库',
      excerpt: '个人复盘框架',
      ownerActorId: owner.actorId,
    });

    // Library 4: OpcOrbit library.
    store.seedLibrary({
      tenantId: owner.tenantId,
      libraryId: 'lib-orbit-terms',
      revision: 'librev-1',
      scope: ORBIT_SPACE,
      label: 'OpcOrbit 产品术语表',
      excerpt: '术语口径',
      ownerActorId: owner.actorId,
    });

    const restrictedAclBefore = store.snapshotLibraryAcl(
      owner.tenantId,
      'lib-buycn-restricted',
    );
    expect(restrictedAclBefore).not.toBeNull();

    // 1. Member attempting to link `lib-buycn-restricted` (no read ACL) MUST be rejected with 403 FORBIDDEN!
    const memberLinkRestricted = await dispatchRoute<PatchBotKnowledgeResult>(
      host.router,
      member,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      {
        body: {
          operationId: 'op-link-member-denied',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: member.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          libraryRefs: [
            {
              libraryId: 'lib-buycn-restricted',
              revision: 'librev-2',
              scope: BUYCN_SPACE,
              label: 'BuyCN 高管底价表',
            },
          ],
        },
      },
    );
    expect(memberLinkRestricted.ok).toBe(false);
    if (!memberLinkRestricted.ok) {
      expect(memberLinkRestricted.httpStatus).toBe(403);
      expect(memberLinkRestricted.error.code).toBe('FORBIDDEN');
    }

    // 2. Owner linking an OpcOrbit library under BuyCN command space MUST be rejected with 403!
    const crossSpaceLink = await dispatchRoute<PatchBotKnowledgeResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      {
        body: {
          operationId: 'op-link-cross-space',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          libraryRefs: [
            {
              libraryId: 'lib-orbit-terms',
              revision: 'librev-1',
              scope: ORBIT_SPACE,
              label: 'OpcOrbit 产品术语表',
            },
          ],
        },
      },
    );
    expect(crossSpaceLink.ok).toBe(false);
    if (!crossSpaceLink.ok) {
      expect(crossSpaceLink.httpStatus).toBe(403);
    }

    // 3. Stale library revision MUST be rejected with 409 REVISION_CONFLICT!
    const staleLibRev = await dispatchRoute<PatchBotKnowledgeResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      {
        body: {
          operationId: 'op-link-stale-librev',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          libraryRefs: [
            {
              libraryId: 'lib-buycn-restricted',
              revision: 'librev-999',
              scope: BUYCN_SPACE,
              label: 'BuyCN 高管底价表',
            },
          ],
        },
      },
    );
    expect(staleLibRev.ok).toBe(false);
    if (!staleLibRev.ok) {
      expect(staleLibRev.httpStatus).toBe(409);
      expect(staleLibRev.error.code).toBe('REVISION_CONFLICT');
    }

    // 4. Owner links personal library first, then links BOTH shared + restricted BuyCN libraries.
    const linkPersonal = await dispatchRoute<PatchBotKnowledgeResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      {
        body: {
          operationId: 'op-link-personal',
          space: PERSONAL_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          libraryRefs: [
            {
              libraryId: 'lib-personal-notes',
              revision: 'librev-1',
              scope: PERSONAL_SPACE,
              label: '个人调研方法库',
            },
          ],
        },
      },
    );
    expect(linkPersonal.ok).toBe(true);
    if (!linkPersonal.ok) return;
    expect(linkPersonal.data.knowledgeRevision).toBe('kbrev-2');

    const linkBuycn = await dispatchRoute<PatchBotKnowledgeResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      {
        body: {
          operationId: 'op-link-buycn',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-2',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-2',
          libraryRefs: [
            {
              libraryId: 'lib-buycn-shared',
              revision: 'librev-1',
              scope: BUYCN_SPACE,
              label: 'BuyCN 公共渠道手册',
            },
            {
              libraryId: 'lib-buycn-restricted',
              revision: 'librev-2',
              scope: BUYCN_SPACE,
              label: 'BuyCN 高管底价表',
            },
          ],
        },
      },
    );
    expect(linkBuycn.ok).toBe(true);
    if (!linkBuycn.ok) return;
    expect(linkBuycn.data.knowledgeRevision).toBe('kbrev-3');

    // 5. Original ACL of `lib-buycn-restricted` MUST remain 100% unchanged!
    const restrictedAclAfter = store.snapshotLibraryAcl(
      owner.tenantId,
      'lib-buycn-restricted',
    );
    expect(restrictedAclAfter).toEqual(restrictedAclBefore);

    // 6. Owner sees BOTH BuyCN libraries AND preserved personal library (BuyCN patch did NOT clobber personal!).
    const ownerBuycnGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(ownerBuycnGet.ok).toBe(true);
    if (ownerBuycnGet.ok) {
      expect(ownerBuycnGet.data.libraries.map((l) => l.libraryId)).toEqual([
        'lib-buycn-restricted',
        'lib-buycn-shared',
      ]);
    }
    const ownerPersonalGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      { query: { space: 'personal' } },
    );
    expect(ownerPersonalGet.ok).toBe(true);
    if (ownerPersonalGet.ok) {
      expect(ownerPersonalGet.data.libraries.map((l) => l.libraryId)).toEqual([
        'lib-personal-notes',
      ]);
    }

    // 7. Member (in BuyCN, can use bot-researcher, but NOT in restricted library ACL)
    //    MUST ONLY see `lib-buycn-shared` — ZERO leakage of `lib-buycn-restricted` in GET or KnowledgeRefPort!
    const memberBuycnGet = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      member,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/knowledge',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(memberBuycnGet.ok).toBe(true);
    if (memberBuycnGet.ok) {
      expect(memberBuycnGet.data.libraries.map((l) => l.libraryId)).toEqual([
        'lib-buycn-shared',
      ]);
      expect(memberBuycnGet.data.effectiveLibraryIds).toEqual([
        'lib-buycn-shared',
      ]);
    }

    const memberPort = await service.listConfirmedKnowledge(member, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(memberPort.ok).toBe(true);
    if (memberPort.ok) {
      expect(memberPort.data.map((i) => i.knowledgeId)).toEqual([
        'lib-buycn-shared',
      ]);
    }

    // Member passing restricted library explicitly in requestedRefs MUST receive `[]`!
    const memberRequestedRestricted = await service.listConfirmedKnowledge(
      member,
      {
        botId: 'bot-researcher',
        space: BUYCN_SPACE,
        requestedRefs: [
          {
            knowledgeId: 'lib-buycn-restricted',
            revision: 'librev-2',
            scope: BUYCN_SPACE,
          },
        ],
      },
    );
    expect(memberRequestedRestricted.ok).toBe(true);
    if (memberRequestedRestricted.ok) {
      expect(memberRequestedRestricted.data).toEqual([]);
    }

    // 8. Live ACL revocation: revoking owner's read access to `lib-buycn-restricted`
    //    MUST immediately hide it on the very next GET and KnowledgeRefPort call!
    store.updateLibraryAcl(owner.tenantId, 'lib-buycn-restricted', {
      deniedActorIds: [owner.actorId],
    });

    const ownerAfterAclRevoke = await service.getBotKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(ownerAfterAclRevoke.ok).toBe(true);
    if (ownerAfterAclRevoke.ok) {
      expect(ownerAfterAclRevoke.data.libraries.map((l) => l.libraryId)).toEqual([
        'lib-buycn-shared',
      ]);
    }
    const ownerPortAfterAclRevoke = await service.listConfirmedKnowledge(owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(ownerPortAfterAclRevoke.ok).toBe(true);
    if (ownerPortAfterAclRevoke.ok) {
      expect(ownerPortAfterAclRevoke.data.map((i) => i.knowledgeId)).toEqual([
        'lib-buycn-shared',
      ]);
    }
  });

  it('isolates personal-space preferences strictly per actor and integrates cleanly with ThreadReadPort & BotPolicyPort', async () => {
    const alice = makeActor({ actorId: 'actor-alice', role: 'owner' });
    const bob = makeActor({ actorId: 'actor-bob', role: 'owner' });

    const personalRef = makeRef({
      space: PERSONAL_SPACE,
      botId: 'bot-personal',
      conversationId: 'conv-alice-1',
      messageId: 'msg-alice-1',
      revision: 'mrev-1',
    });

    // Stub ThreadReadPort (A1 -> B4)
    const threadReadPort: ThreadReadPort = {
      async getMessageByRef(actor, ref) {
        if (actor.actorId !== alice.actorId) {
          return wb30Err('FORBIDDEN', 'Message belongs to another user.');
        }
        if (ref.messageId !== personalRef.messageId) {
          return wb30Err('NOT_FOUND', 'Message not found.');
        }
        return wb30Ok({
          ref: personalRef,
          role: 'assistant',
          authorId: 'bot-personal',
          text: '个人复盘模板建议',
          createdAt: '2026-12-31T01:00:00.000Z',
          runId: 'run-1',
          requestId: 'req-1',
          attachmentIds: [],
          sourceLinkKey: null,
        });
      },
      async getMessagesByIds() {
        return wb30Ok([]);
      },
    };

    // Stub BotPolicyPort (A4 -> B4): alice can edit; deactivated bot cannot edit.
    const botPolicyPort: BotPolicyPort = {
      async getBotPolicy(actor, input) {
        if (input.botId === 'bot-deactivated') {
          return wb30Ok({
            botId: 'bot-deactivated',
            space: input.space,
            botRevision: 'botrev-2',
            permissionRevision: 'permrev-1',
            modelRevision: 'modelrev-1',
            knowledgeRevision: 'kbrev-1',
            policyEpoch: actor.policyEpoch,
            lifecycle: 'deactivated',
            runtime: 'offline',
            capabilities: {
              canStart: false,
              canEdit: false,
              canPause: false,
              canResume: false,
              canCopy: true,
              unavailableReason: 'lifecycle_deactivated',
            },
            configuredModelId: 'offline-stub-default',
          });
        }
        if (input.space.kind === 'personal' && actor.actorId !== alice.actorId) {
          return wb30Err('NOT_FOUND', 'Personal bot is private to owner.');
        }
        return wb30Ok({
          botId: input.botId,
          space: input.space,
          botRevision: 'botrev-1',
          permissionRevision: 'permrev-1',
          modelRevision: 'modelrev-1',
          knowledgeRevision: 'kbrev-1',
          policyEpoch: actor.policyEpoch,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: {
            canStart: true,
            canEdit: actor.role === 'owner' || actor.role === 'member',
            canPause: true,
            canResume: false,
            canCopy: true,
            unavailableReason: null,
          },
          configuredModelId: 'offline-stub-default',
        });
      },
      async assertCanStart(actor, input) {
        return this.getBotPolicy(actor, input);
      },
    };

    const { host, service } = setupKnowledgeHarness({
      threadReadPort,
      botPolicyPort,
    });
    host.grantActor(alice, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(bob, { allowedProjectIds: ['proj-buycn'] });

    // Deactivated bot rejected via BotPolicyPort.capabilities.canEdit === false
    const deactivatedRes = await service.patchBotKnowledge(alice, {
      operationId: 'op-deactivated-patch',
      space: BUYCN_SPACE,
      expectedRevision: 'kbrev-1',
      expectedPolicyEpoch: alice.policyEpoch,
      botId: 'bot-deactivated',
      expectedKnowledgeRevision: 'kbrev-1',
      libraryRefs: [],
    });
    expect(deactivatedRes.ok).toBe(false);
    if (!deactivatedRes.ok) {
      expect(deactivatedRes.httpStatus).toBe(403);
      expect(deactivatedRes.error.code).toBe('FORBIDDEN');
    }

    // Alice creates & confirms a personal preference via ThreadReadPort + BotPolicyPort lazy init
    const createRes = await service.createPreference(alice, {
      operationId: 'op-alice-personal-create',
      space: PERSONAL_SPACE,
      expectedRevision: 'kbrev-1',
      expectedPolicyEpoch: alice.policyEpoch,
      botId: 'bot-personal',
      expectedKnowledgeRevision: 'kbrev-1',
      sourceRef: personalRef,
      sourceVersion: 'mrev-1',
      excerpt: '个人复盘按行动项优先排序',
    });
    expect(createRes.ok).toBe(true);
    if (!createRes.ok) return;
    const prefId = createRes.data.preference.preferenceId;

    const confirmRes = await service.confirmPreference(alice, {
      operationId: 'op-alice-personal-confirm',
      space: PERSONAL_SPACE,
      expectedRevision: 'kbrev-2',
      expectedPolicyEpoch: alice.policyEpoch,
      botId: 'bot-personal',
      preferenceId: prefId,
      expectedKnowledgeRevision: 'kbrev-2',
      scope: PERSONAL_SPACE,
    });
    expect(confirmRes.ok).toBe(true);

    // Alice sees it in personal space
    const alicePort = await service.listConfirmedKnowledge(alice, {
      botId: 'bot-personal',
      space: PERSONAL_SPACE,
    });
    expect(alicePort.ok && alicePort.data).toHaveLength(1);

    // Bob (same tenant) MUST NOT see Alice's personal bot or personal preference!
    const bobPort = await service.listConfirmedKnowledge(bob, {
      botId: 'bot-personal',
      space: PERSONAL_SPACE,
    });
    expect(bobPort.ok).toBe(false);
    if (!bobPort.ok) {
      expect(bobPort.httpStatus).toBe(404);
    }
  });

  it('rolls back store atomically on tx failure, rejects prototype pollution & route mismatches, audits append-only schema.sql, and enforces commercial isolation', async () => {
    const { host, store, service } = setupKnowledgeHarness();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    store.seedBot({
      tenantId: owner.tenantId,
      botId: 'bot-r1',
      ownerActorId: owner.actorId,
      allowedSpaces: [BUYCN_SPACE],
      policyEpoch: owner.policyEpoch,
    });

    // 1. Atomic rollback when an internal tx fails mid-write
    const failingStore = new InMemoryKnowledgeStore();
    host.registerTransactionalSlice(
      Object.assign(failingStore, { name: 'wb30-knowledge-rollback-test' }),
    );
    failingStore.seedBot({
      tenantId: owner.tenantId,
      botId: 'bot-crash',
      ownerActorId: owner.actorId,
      allowedSpaces: [BUYCN_SPACE],
      policyEpoch: owner.policyEpoch,
    });
    const ref = makeRef({ botId: 'bot-crash' });
    failingStore.seedSource({
      tenantId: owner.tenantId,
      ref,
      sourceVersion: 'src-v1',
      ownerActorId: owner.actorId,
    });

    const crashingService = createKnowledgeService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      store: {
        getBot: failingStore.getBot.bind(failingStore),
        saveBot: failingStore.saveBot.bind(failingStore),
        listLinksForBot: failingStore.listLinksForBot.bind(failingStore),
        replaceLinksForBotSpace:
          failingStore.replaceLinksForBotSpace.bind(failingStore),
        listPreferencesForBot:
          failingStore.listPreferencesForBot.bind(failingStore),
        getPreference: failingStore.getPreference.bind(failingStore),
        savePreference: failingStore.savePreference.bind(failingStore),
        listPreferenceAudit: failingStore.listPreferenceAudit.bind(failingStore),
        appendPreferenceAudit: async () => {
          throw new Error('simulated_audit_write_failure');
        },
      },
      libraryAclPort: failingStore,
      sourceReadPort: failingStore,
    });

    await expect(
      crashingService.createPreference(owner, {
        operationId: 'op-crash-tx',
        space: BUYCN_SPACE,
        expectedRevision: 'kbrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-crash',
        expectedKnowledgeRevision: 'kbrev-1',
        sourceRef: ref,
        sourceVersion: 'src-v1',
        excerpt: '回滚测试内容',
      }),
    ).rejects.toThrow('simulated_audit_write_failure');

    // Verify complete rollback: knowledgeRevision still kbrev-1, 0 preferences, 0 operation records!
    const botAfterCrash = await failingStore.getBot(owner.tenantId, 'bot-crash');
    expect(botAfterCrash?.knowledgeRevision).toBe('kbrev-1');
    const prefsAfterCrash = await failingStore.listPreferencesForBot(
      owner.tenantId,
      'bot-crash',
    );
    expect(prefsAfterCrash).toHaveLength(0);
    const opAfterCrash = await host.lookupOperation(owner, 'op-crash-tx');
    expect(opAfterCrash.ok && opAfterCrash.data.state).toBe('unknown');

    // 2. Prototype-pollution defense & route parameter mismatch rejection
    const pollutedBody = JSON.parse(
      '{"operationId":"op-proto","space":{"kind":"project","projectId":"proj-buycn"},"expectedRevision":"kbrev-1","expectedPolicyEpoch":2,"expectedKnowledgeRevision":"kbrev-1","libraryRefs":[],"__proto__":{"polluted":true}}',
    ) as unknown;
    const protoRes = await dispatchRoute(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-r1/knowledge',
      { body: pollutedBody },
    );
    expect(protoRes.ok).toBe(false);
    if (!protoRes.ok) {
      expect(protoRes.httpStatus).toBe(400);
      expect(protoRes.error.code).toBe('VALIDATION_ERROR');
    }

    const mismatchBotRes = await dispatchRoute(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-r1/knowledge',
      {
        body: {
          operationId: 'op-mismatch-bot',
          botId: 'bot-other',
          space: BUYCN_SPACE,
          expectedRevision: 'kbrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedKnowledgeRevision: 'kbrev-1',
          libraryRefs: [],
        },
      },
    );
    expect(mismatchBotRes.ok).toBe(false);
    if (!mismatchBotRes.ok) {
      expect(mismatchBotRes.httpStatus).toBe(400);
    }

    const personalWithProjQuery = await dispatchRoute(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-r1/knowledge',
      { query: { space: 'personal', projectId: 'proj-buycn' } },
    );
    expect(personalWithProjQuery.ok).toBe(false);
    if (!personalWithProjQuery.ok) {
      expect(personalWithProjQuery.httpStatus).toBe(400);
    }

    // All 6 B4 routes registered cleanly without collision
    expect(host.router.list().filter((r) => r.slice === 'knowledge')).toHaveLength(
      6,
    );
    expect(WB30_KNOWLEDGE_ROUTES.getKnowledge).toBe(
      '/api/plane1/ip01/wb30/bots/:id/knowledge',
    );
    expect(service.getCacheStats().entries).toBe(0);

    // 3. Static append-only DDL audit on `schema.sql`
    const sqlPath = path.join(KNOWLEDGE_SRC_DIR, 'schema.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    const strippedSql = rawSql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');

    expect(strippedSql).toMatch(
      /CREATE TABLE IF NOT EXISTS wb30_bot_knowledge_links\b/i,
    );
    expect(strippedSql).toMatch(
      /CREATE TABLE IF NOT EXISTS wb30_bot_preferences\b/i,
    );
    expect(strippedSql).toMatch(
      /CREATE TABLE IF NOT EXISTS wb30_bot_preference_audit\b/i,
    );
    expect(strippedSql).toMatch(/CREATE INDEX IF NOT EXISTS\b/i);

    const destructivePatterns = [
      /\bDROP\b/i,
      /\bTRUNCATE\b/i,
      /\bALTER\s+TABLE\b/i,
      /\bDELETE\s+FROM\b/i,
      /\bUPDATE\s+\w+\s+SET\b/i,
    ];
    for (const pattern of destructivePatterns) {
      expect(rawSql).not.toMatch(pattern);
      expect(strippedSql).not.toMatch(pattern);
    }

    // 4. Commercial build isolation & zero cross-slice runtime imports
    const srcFiles = fs
      .readdirSync(KNOWLEDGE_SRC_DIR)
      .filter((f) => f.endsWith('.ts'));
    expect(srcFiles.length).toBeGreaterThanOrEqual(4);
    for (const file of srcFiles) {
      const content = fs.readFileSync(path.join(KNOWLEDGE_SRC_DIR, file), 'utf8');
      expect(content).not.toMatch(/['"](\.\.\/)*features\//);
      expect(content).not.toMatch(/['"](\.\.\/)*app\//);
      expect(content).not.toMatch(/['"]\.\.\/directory\//);
    }
  });

  it('enforces multi-space unfiltered GET isolation, direct pending-candidate revocation, and idempotency/OCC/revocation on confirm & revoke', async () => {
    const { host, store, service } = setupKnowledgeHarness();
    const owner = makeActor({ actorId: 'actor-owner', role: 'owner' });
    const memberBuycnOnly = makeActor({ actorId: 'actor-member-buycn', role: 'member' });
    const readOnly = makeActor({ actorId: 'actor-ro', role: 'readonly' });

    host.grantActor(owner, { allowedProjectIds: ['proj-buycn', 'proj-orbit'] });
    host.grantActor(memberBuycnOnly, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(readOnly, { allowedProjectIds: ['proj-buycn'] });

    store.seedBot({
      tenantId: owner.tenantId,
      botId: 'bot-multi',
      ownerActorId: owner.actorId,
      allowedSpaces: [PERSONAL_SPACE, BUYCN_SPACE, ORBIT_SPACE],
      policyEpoch: owner.policyEpoch,
    });
    store.seedLibrary({
      tenantId: owner.tenantId,
      libraryId: 'lib-pers',
      scope: PERSONAL_SPACE,
      label: 'Owner 私有笔记',
      ownerActorId: owner.actorId,
    });
    store.seedLibrary({
      tenantId: owner.tenantId,
      libraryId: 'lib-buycn-open',
      scope: BUYCN_SPACE,
      label: 'BuyCN 开放资料',
      ownerActorId: owner.actorId,
    });
    store.seedLibrary({
      tenantId: owner.tenantId,
      libraryId: 'lib-orbit-only',
      scope: ORBIT_SPACE,
      label: 'OpcOrbit 资料',
      ownerActorId: owner.actorId,
    });

    const buycnSrc = makeRef({
      space: BUYCN_SPACE,
      botId: 'bot-multi',
      conversationId: 'conv-b1',
      messageId: 'msg-b1',
      revision: 'src-b1',
    });
    const personalSrc = makeRef({
      space: PERSONAL_SPACE,
      botId: 'bot-multi',
      conversationId: 'conv-p1',
      messageId: 'msg-p1',
      revision: 'src-p1',
    });
    store.seedSource({
      tenantId: owner.tenantId,
      ref: buycnSrc,
      sourceVersion: 'src-b1',
      ownerActorId: owner.actorId,
    });
    store.seedSource({
      tenantId: owner.tenantId,
      ref: personalSrc,
      sourceVersion: 'src-p1',
      ownerActorId: owner.actorId,
    });

    // Link libraries across personal, BuyCN, and OpcOrbit
    await service.patchBotKnowledge(owner, {
      operationId: 'op-m-link-pers',
      space: PERSONAL_SPACE,
      expectedRevision: 'kbrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-multi',
      expectedKnowledgeRevision: 'kbrev-1',
      libraryRefs: [
        { libraryId: 'lib-pers', revision: 'librev-1', scope: PERSONAL_SPACE, label: 'Owner 私有笔记' },
      ],
    });
    await service.patchBotKnowledge(owner, {
      operationId: 'op-m-link-buycn',
      space: BUYCN_SPACE,
      expectedRevision: 'kbrev-2',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-multi',
      expectedKnowledgeRevision: 'kbrev-2',
      libraryRefs: [
        { libraryId: 'lib-buycn-open', revision: 'librev-1', scope: BUYCN_SPACE, label: 'BuyCN 开放资料' },
      ],
    });
    await service.patchBotKnowledge(owner, {
      operationId: 'op-m-link-orbit',
      space: ORBIT_SPACE,
      expectedRevision: 'kbrev-3',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-multi',
      expectedKnowledgeRevision: 'kbrev-3',
      libraryRefs: [
        { libraryId: 'lib-orbit-only', revision: 'librev-1', scope: ORBIT_SPACE, label: 'OpcOrbit 资料' },
      ],
    });

    // Create personal preference + BuyCN pending preference
    const persPref = await service.createPreference(owner, {
      operationId: 'op-m-pref-pers',
      space: PERSONAL_SPACE,
      expectedRevision: 'kbrev-4',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-multi',
      expectedKnowledgeRevision: 'kbrev-4',
      sourceRef: personalSrc,
      sourceVersion: 'src-p1',
      excerpt: '仅 Owner 个人可见的偏好',
    });
    expect(persPref.ok).toBe(true);
    if (!persPref.ok) return;

    const buycnPref = await service.createPreference(owner, {
      operationId: 'op-m-pref-buycn',
      space: BUYCN_SPACE,
      expectedRevision: 'kbrev-5',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-multi',
      expectedKnowledgeRevision: 'kbrev-5',
      sourceRef: buycnSrc,
      sourceVersion: 'src-b1',
      excerpt: 'BuyCN 候选待撤回',
    });
    expect(buycnPref.ok).toBe(true);
    if (!buycnPref.ok) return;
    const buycnPrefId = buycnPref.data.preference.preferenceId;

    // Unfiltered GET /bots/bot-multi/knowledge by memberBuycnOnly sees ONLY BuyCN (zero personal, zero OpcOrbit!)
    const memberAll = await dispatchRoute<GetBotKnowledgeProjectionResult>(
      host.router,
      memberBuycnOnly,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-multi/knowledge',
    );
    expect(memberAll.ok).toBe(true);
    if (memberAll.ok) {
      expect(memberAll.data.libraries.map((l) => l.libraryId)).toEqual(['lib-buycn-open']);
      expect(memberAll.data.preferences.map((p) => p.preferenceId)).toEqual([buycnPrefId]);
      expect(memberAll.data.effectivePreferenceIds).toEqual([]);
    }

    // Readonly role cannot confirm or revoke
    const roRevoke = await service.revokePreference(readOnly, {
      operationId: 'op-ro-revoke',
      space: BUYCN_SPACE,
      expectedRevision: 'kbrev-6',
      expectedPolicyEpoch: readOnly.policyEpoch,
      botId: 'bot-multi',
      preferenceId: buycnPrefId,
      expectedKnowledgeRevision: 'kbrev-6',
      scope: BUYCN_SPACE,
    });
    expect(roRevoke.ok).toBe(false);
    if (!roRevoke.ok) {
      expect(roRevoke.httpStatus).toBe(403);
      expect(roRevoke.error.code).toBe('READ_ONLY_ROLE');
    }

    // Direct revoke of a `pending` candidate + concurrent same-key idempotency + payload mismatch
    const revokeCmd = {
      operationId: 'op-revoke-pending-1',
      space: BUYCN_SPACE,
      expectedRevision: 'kbrev-6',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-multi',
      preferenceId: buycnPrefId,
      expectedKnowledgeRevision: 'kbrev-6',
      scope: BUYCN_SPACE,
    } as const;
    const [revA, revB] = await Promise.all([
      service.revokePreference(owner, revokeCmd),
      service.revokePreference(owner, revokeCmd),
    ]);
    expect(revA.ok && revB.ok).toBe(true);
    if (revA.ok && revB.ok) {
      expect(revA.data.receipt.receiptId).toBe(revB.data.receipt.receiptId);
      expect(revA.data.preference.state).toBe('revoked');
      expect(revA.data.preference.sourceRef).toEqual(buycnSrc);
      expect(revA.data.preference.sourceVersion).toBe('src-b1');
      expect(revA.replayed || revB.replayed).toBe(true);
    }

    // Same operationId with different preferenceId -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    const mismatchRevoke = await service.revokePreference(owner, {
      ...revokeCmd,
      preferenceId: persPref.data.preference.preferenceId,
    });
    expect(mismatchRevoke.ok).toBe(false);
    if (!mismatchRevoke.ok) {
      expect(mismatchRevoke.httpStatus).toBe(409);
      expect(mismatchRevoke.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // Audit trail reflects `pending -> revoked` with intact sourceRef & sourceVersion
    const pendingRevokeAudit = await service.listPreferenceAudit(owner, {
      botId: 'bot-multi',
      preferenceId: buycnPrefId,
      space: BUYCN_SPACE,
    });
    expect(pendingRevokeAudit.ok).toBe(true);
    if (pendingRevokeAudit.ok) {
      expect(pendingRevokeAudit.data.entries.map((e) => e.action)).toEqual([
        'created',
        'revoked',
      ]);
      expect(pendingRevokeAudit.data.entries[1]?.fromState).toBe('pending');
      expect(pendingRevokeAudit.data.entries[1]?.toState).toBe('revoked');
      expect(pendingRevokeAudit.data.entries[1]?.sourceVersion).toBe('src-b1');
    }

    // Revoking actor blocks replay of previously committed revokePreference
    host.revokeActor(owner.tenantId, owner.actorId, 'killed');
    const revokedReplay = await service.revokePreference(owner, revokeCmd);
    expect(revokedReplay.ok).toBe(false);
    if (!revokedReplay.ok) {
      expect(revokedReplay.httpStatus).toBe(403);
      expect(revokedReplay.error.code).toBe('ACTOR_REVOKED');
    }
  });
});
