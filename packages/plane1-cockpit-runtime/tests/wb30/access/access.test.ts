/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B2 ACCESS Verification Suite:
 * 1. Full 3×3×3 (27-case) intersection lattice + fail-closed & role write-guard verification
 * 2. Tri-state permission save, reopen/restart readback & entry-by-entry audit consistency
 * 3. Skill toggles & structure-only bot copy strictly preserve `addedGrantIds === []` (0 escalation)
 * 4. Real-time `evaluateEffectiveToolAccess` (allow / single-use confirm / deny-always-wins / BotPolicyPort)
 * 5. B10-denied guarded artifact save (`403`/`404` + verifiable denial audit + 0 artifacts & 0 invites)
 * 6. Mandatory 7-check security/concurrency/isolation/revocation/restart suite via `runWb30CoreSecurityAndConcurrencySuite`
 * 7. Atomic tx rollback, cross-space audit isolation, router collision-freedom, prototype-pollution, append-only DDL & commercial isolation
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
  type Wb30ToolAccessMode,
} from '../../../src/wb30/core/index.ts';
import {
  InMemoryDirectoryStore,
  createDirectoryService,
  registerDirectoryRoutes,
} from '../../../src/wb30/directory/index.ts';
import {
  InMemoryAccessStore,
  WB30_ACCESS_ROUTES,
  WB30_TOOL_ACCESS_MODES,
  allowedModesForCeiling,
  computeEffectiveIntersection,
  createAccessService,
  evaluateEffectiveToolAccess,
  intersectToolAccessModes,
  registerAccessRoutes,
  type AccessAuditResult,
  type AccessPatchResult,
  type AccessService,
  type AccessViewResult,
  type Wb30ActionConfirmation,
} from '../../../src/wb30/access/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACCESS_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/access');
const REPO_ROOT = path.resolve(__dirname, '../../../../..');

const PERSONAL_SPACE: Wb30Space = Object.freeze({ kind: 'personal' });
const BUYCN_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-buycn',
});
const OPCORBIT_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'wb30-opcorbit',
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

function setupAccessHarness(options?: {
  snapshot?: string;
  withDirectoryBotPolicy?: boolean;
}) {
  const host = createInMemoryWb30CoreHost({
    initialIso: '2026-12-31T01:00:00.000Z',
    snapshot: options?.snapshot,
  });
  const accessStore = new InMemoryAccessStore({ clock: host.clock });
  host.registerTransactionalSlice(accessStore);

  let directoryStore: InMemoryDirectoryStore | undefined;
  let directoryService: ReturnType<typeof createDirectoryService> | undefined;
  if (options?.withDirectoryBotPolicy) {
    directoryStore = new InMemoryDirectoryStore({ clock: host.clock });
    host.registerTransactionalSlice(directoryStore);
    directoryService = createDirectoryService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      store: directoryStore,
    });
  }

  const service = createAccessService({
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
    store: accessStore,
    botPolicyPort: directoryService?.botPolicyPort,
  });

  registerAccessRoutes(host.router, service);
  if (directoryService) {
    registerDirectoryRoutes(host.router, directoryService);
  }

  const owner = makeActor();
  const member = makeActor({ actorId: 'actor-member-2', role: 'member' });
  const readonlyActor = makeActor({ actorId: 'actor-readonly-3', role: 'readonly' });
  const reviewerActor = makeActor({ actorId: 'actor-reviewer-4', role: 'reviewer' });
  const foreignTenant = makeActor({
    tenantId: 'tenant-other',
    actorId: 'actor-foreign-5',
    role: 'owner',
  });

  if (!options?.snapshot) {
    host.grantActor(owner, {
      allowedProjectIds: ['proj-buycn', 'wb30-opcorbit'],
    });
    host.grantActor(member, {
      allowedProjectIds: ['proj-buycn', 'wb30-opcorbit'],
    });
    host.grantActor(readonlyActor, {
      allowedProjectIds: ['proj-buycn', 'wb30-opcorbit'],
    });
    host.grantActor(reviewerActor, {
      allowedProjectIds: ['proj-buycn', 'wb30-opcorbit'],
    });
    host.grantActor(foreignTenant, {
      allowedProjectIds: ['proj-buycn', 'wb30-opcorbit'],
    });

    // Seed default subject policies (owner & member allowed within policy ceilings).
    for (const actor of [owner, member, readonlyActor, reviewerActor]) {
      accessStore.setSubjectPolicy({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        toolModes: {
          attachment: 'allow',
          web: 'allow',
          write: 'allow',
          send: 'deny',
        },
      });
    }

    // Seed project/personal policies matching B10 fixture ceilings.
    for (const space of [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE]) {
      accessStore.setProjectPolicy({
        tenantId: owner.tenantId,
        space,
        toolModes: {
          attachment: 'allow',
          web: 'allow',
          write: 'confirm',
          send: 'deny',
        },
      });
    }

    // Seed researcher bot matching B10 profile defaults.
    accessStore.seedBotAccess({
      botId: 'bot-researcher',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      permissionVersion: 1,
      permissionRevision: 'perm-v1',
      policyEpoch: owner.policyEpoch,
      skills: [
        {
          skillId: 'verify',
          label: '资料核查',
          description: '核对选定资料，附上出处。',
          enabled: true,
          editable: true,
        },
        {
          skillId: 'compare',
          label: '方案对比',
          description: '整理差异、风险和待确认项。',
          enabled: true,
          editable: true,
        },
        {
          skillId: 'locked-skill',
          label: '合规校验',
          description: '组织强制启用，不可关闭。',
          enabled: true,
          editable: false,
        },
      ],
      tools: [
        {
          toolId: 'attachment',
          label: '读取附件',
          description: '只读取当前会话中选择的材料。',
          mode: 'allow',
          ceilingMode: 'allow',
          requiresWriteRole: false,
        },
        {
          toolId: 'web',
          label: '联网查证',
          description: '使用获准的搜索工具。',
          mode: 'confirm',
          ceilingMode: 'allow',
          requiresWriteRole: false,
        },
        {
          toolId: 'write',
          label: '写入项目文件',
          description: '仅限已加入的项目。',
          mode: 'confirm',
          ceilingMode: 'confirm',
          requiresWriteRole: true,
        },
        {
          toolId: 'send',
          label: '对外发送',
          description: '包括邮件和邀请。',
          mode: 'deny',
          ceilingMode: 'deny',
          requiresWriteRole: true,
        },
      ],
      locations: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
    });
  }

  return {
    host,
    accessStore,
    directoryStore,
    directoryService,
    service,
    owner,
    member,
    readonlyActor,
    reviewerActor,
    foreignTenant,
  };
}

describe('OOH-WB1230-BE-B2 ACCESS · Policy, Tri-State Persistence, Intersection & Audit', () => {
  it('enforces the full 3×3×3 permission intersection lattice with deny-always-wins and fail-closed defaults', () => {
    const modes: readonly Wb30ToolAccessMode[] = WB30_TOOL_ACCESS_MODES;
    let totalCases = 0;

    for (const subjectToolMode of modes) {
      for (const projectPolicyMode of modes) {
        for (const botToolMode of modes) {
          totalCases += 1;
          const res = computeEffectiveIntersection({
            actorRole: 'owner',
            requiresWriteRole: true,
            subjectToolMode,
            projectPolicyMode,
            botToolMode,
          });

          const expected: Wb30ToolAccessMode =
            subjectToolMode === 'deny' ||
            projectPolicyMode === 'deny' ||
            botToolMode === 'deny'
              ? 'deny'
              : subjectToolMode === 'confirm' ||
                  projectPolicyMode === 'confirm' ||
                  botToolMode === 'confirm'
                ? 'confirm'
                : 'allow';

          expect(res.effectiveMode).toBe(expected);
          expect(
            intersectToolAccessModes([
              subjectToolMode,
              projectPolicyMode,
              botToolMode,
            ]),
          ).toBe(expected);

          if (subjectToolMode === 'deny') {
            expect(res.deniedByLayers).toContain('subject');
          }
          if (projectPolicyMode === 'deny') {
            expect(res.deniedByLayers).toContain('project_policy');
          }
          if (botToolMode === 'deny') {
            expect(res.deniedByLayers).toContain('bot_scope');
          }
        }
      }
    }
    expect(totalCases).toBe(27);

    // Fail-closed on empty, null, undefined, or unrecognized mode values.
    expect(intersectToolAccessModes([])).toBe('deny');
    expect(intersectToolAccessModes(['allow', null, 'allow'])).toBe('deny');
    expect(intersectToolAccessModes(['allow', undefined])).toBe('deny');
    expect(
      computeEffectiveIntersection({
        actorRole: 'owner',
        requiresWriteRole: false,
        subjectToolMode: 'allow',
        projectPolicyMode: 'unknown_mode' as Wb30ToolAccessMode,
        botToolMode: 'allow',
      }).effectiveMode,
    ).toBe('deny');

    // Read-only and reviewer roles are always denied for write tools even when all 3 layers say allow.
    for (const role of ['readonly', 'reviewer'] as const) {
      const writeEval = computeEffectiveIntersection({
        actorRole: role,
        requiresWriteRole: true,
        subjectToolMode: 'allow',
        projectPolicyMode: 'allow',
        botToolMode: 'allow',
      });
      expect(writeEval.effectiveMode).toBe('deny');
      expect(writeEval.deniedByLayers).toEqual(['subject']);
      expect(writeEval.allowedModes).toEqual(['deny']);
    }

    // Allowed UI choices strictly respect policy ceilings.
    expect(allowedModesForCeiling('allow')).toEqual(['allow', 'confirm', 'deny']);
    expect(allowedModesForCeiling('confirm')).toEqual(['confirm', 'deny']);
    expect(allowedModesForCeiling('deny')).toEqual(['deny']);
  });

  it('persists tri-state permissions, survives restart reopen, and matches immutable audit entries 1-to-1', async () => {
    const h = setupAccessHarness();

    // Baseline GET via router.
    const baseline = await dispatchRoute<AccessViewResult>(
      h.host.router,
      h.owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/access',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(baseline.ok).toBe(true);
    if (!baseline.ok) return;

    expect(baseline.data.permissionRevision).toBe('perm-v1');
    expect(baseline.data.tools.map((t) => [t.id, t.label, t.mode, t.allowedModes])).toEqual([
      ['attachment', '读取附件', 'allow', ['allow', 'confirm', 'deny']],
      ['web', '联网查证', 'confirm', ['allow', 'confirm', 'deny']],
      ['write', '写入项目文件', 'confirm', ['confirm', 'deny']],
      ['send', '对外发送', 'deny', ['deny']],
    ]);
    expect(baseline.data.effectiveGrantIds).toEqual([
      'grant:space:project:proj-buycn',
      'grant:tool:attachment',
      'grant:tool:web',
      'grant:tool:write',
    ]);

    // Step 1: Change write from confirm -> deny via canonical PatchBotAccessCmd.
    h.host.clock.advanceMs(5_000);
    const patch1 = await dispatchRoute<AccessPatchResult>(
      h.host.router,
      h.owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/access',
      {
        body: {
          operationId: 'op-b10-write-deny',
          space: BUYCN_SPACE,
          expectedRevision: 'perm-v1',
          expectedPermissionRevision: 'perm-v1',
          expectedPolicyEpoch: h.owner.policyEpoch,
          botId: 'bot-researcher',
          skillChanges: [],
          toolChanges: [{ toolId: 'write', mode: 'deny' }],
          locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
        },
      },
    );
    expect(patch1.ok).toBe(true);
    if (!patch1.ok) return;

    expect(patch1.data.permissionRevision).toBe('perm-v2');
    expect(patch1.data.addedGrantIds).toEqual([]);
    expect(patch1.data.effectiveGrantIds).not.toContain('grant:tool:write');
    expect(patch1.data.receipt.serverVerified).toBe(true);

    // Step 2: Change attachment -> confirm & web -> allow using task-prompt alias fields (`id`, `locationIds`).
    h.host.clock.advanceMs(5_000);
    const patch2 = await dispatchRoute<AccessPatchResult>(
      h.host.router,
      h.owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/access',
      {
        body: {
          operationId: 'op-b10-tristate-2',
          space: BUYCN_SPACE,
          expectedRevision: 'perm-v2',
          expectedPolicyEpoch: h.owner.policyEpoch,
          skillChanges: [],
          toolChanges: [
            { id: 'attachment', mode: 'confirm' },
            { id: 'web', mode: 'allow' },
          ],
          locationIds: ['personal', 'proj-buycn', 'wb30-opcorbit'],
        },
      },
    );
    expect(patch2.ok).toBe(true);
    if (!patch2.ok) return;
    expect(patch2.data.permissionRevision).toBe('perm-v3');
    expect(patch2.data.addedGrantIds).toEqual([]);

    // Simulate full process restart from serialized snapshot and reopen.
    const restarted = setupAccessHarness({
      snapshot: h.host.serializeSnapshot(),
    });

    const reopened = await dispatchRoute<AccessViewResult>(
      restarted.host.router,
      restarted.owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/access',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.data.permissionRevision).toBe('perm-v3');
    expect(reopened.data.tools.map((t) => [t.toolId, t.mode])).toEqual([
      ['attachment', 'confirm'],
      ['web', 'allow'],
      ['write', 'deny'],
      ['send', 'deny'],
    ]);

    // Audit readback matches every persisted mutation 1-to-1.
    const audit = await dispatchRoute<AccessAuditResult>(
      restarted.host.router,
      restarted.owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/access/audit',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(audit.ok).toBe(true);
    if (!audit.ok) return;
    expect(audit.data.permissionRevision).toBe('perm-v3');
    expect(audit.data.entries).toHaveLength(2);

    const [entry1, entry2] = audit.data.entries;
    expect(entry1).toBeDefined();
    expect(entry2).toBeDefined();
    expect(entry1?.auditId).toBe(patch1.data.auditId);
    expect(entry1?.actor).toBe(h.owner.actorId);
    expect(entry1?.actorId).toBe(h.owner.actorId);
    expect(entry1?.revision).toBe('perm-v2');
    expect(entry1?.permissionRevision).toBe('perm-v2');
    expect(entry1?.summary).toMatch(/写入项目文件.*每次确认.*禁止/);
    expect(entry1?.before).toMatchObject({ permissionRevision: 'perm-v1' });
    expect(entry1?.after).toMatchObject({
      permissionRevision: 'perm-v2',
      addedGrantIds: [],
    });

    expect(entry2?.auditId).toBe(patch2.data.auditId);
    expect(entry2?.revision).toBe('perm-v3');
    expect(entry2?.summary).toMatch(/读取附件.*允许.*每次确认/);
    expect(entry2?.summary).toMatch(/联网查证.*每次确认.*允许/);
  });

  it('guarantees skill toggles, ceiling escalation attempts, and structure-only copies NEVER add grants (addedGrantIds === [])', async () => {
    const h = setupAccessHarness();

    const beforeRead = await h.service.getBotAccess(h.owner, {
      botId: 'bot-researcher',
      space: BUYCN_SPACE,
    });
    expect(beforeRead.ok).toBe(true);
    if (!beforeRead.ok) return;
    const baselineGrants = beforeRead.data.effectiveGrantIds;

    // 1. Disable skill `compare` -> addedGrantIds === [] and effectiveGrantIds unchanged.
    const disableSkill = await h.service.patchBotAccess(h.owner, {
      operationId: 'op-skill-off',
      space: BUYCN_SPACE,
      expectedRevision: 'perm-v1',
      expectedPermissionRevision: 'perm-v1',
      expectedPolicyEpoch: h.owner.policyEpoch,
      botId: 'bot-researcher',
      skillChanges: [{ skillId: 'compare', enabled: false }],
      toolChanges: [],
      locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
    });
    expect(disableSkill.ok).toBe(true);
    if (!disableSkill.ok) return;
    expect(disableSkill.data.addedGrantIds).toEqual([]);
    expect(disableSkill.data.effectiveGrantIds).toEqual(baselineGrants);

    // 2. Re-enable skill `compare` -> addedGrantIds === [] and effectiveGrantIds unchanged.
    const enableSkill = await h.service.patchBotAccess(h.owner, {
      operationId: 'op-skill-on',
      space: BUYCN_SPACE,
      expectedRevision: disableSkill.data.permissionRevision,
      expectedPermissionRevision: disableSkill.data.permissionRevision,
      expectedPolicyEpoch: h.owner.policyEpoch,
      botId: 'bot-researcher',
      skillChanges: [{ skillId: 'compare', enabled: true }],
      toolChanges: [],
      locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
    });
    expect(enableSkill.ok).toBe(true);
    if (!enableSkill.ok) return;
    expect(enableSkill.data.addedGrantIds).toEqual([]);
    expect(enableSkill.data.effectiveGrantIds).toEqual(baselineGrants);

    // 3. Locked skill cannot be toggled (403 FORBIDDEN).
    const toggleLockedSkill = await h.service.patchBotAccess(h.owner, {
      operationId: 'op-skill-locked',
      space: BUYCN_SPACE,
      expectedRevision: enableSkill.data.permissionRevision,
      expectedPermissionRevision: enableSkill.data.permissionRevision,
      expectedPolicyEpoch: h.owner.policyEpoch,
      botId: 'bot-researcher',
      skillChanges: [{ skillId: 'locked-skill', enabled: false }],
      toolChanges: [],
      locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
    });
    expect(toggleLockedSkill.ok).toBe(false);
    if (!toggleLockedSkill.ok) {
      expect(toggleLockedSkill.httpStatus).toBe(403);
      expect(toggleLockedSkill.error.code).toBe('FORBIDDEN');
    }

    // 4. Attempting to elevate `send` (deny ceiling) or `write` (confirm ceiling) is rejected 403.
    const elevateSend = await h.service.patchBotAccess(h.owner, {
      operationId: 'op-escalate-send',
      space: BUYCN_SPACE,
      expectedRevision: enableSkill.data.permissionRevision,
      expectedPermissionRevision: enableSkill.data.permissionRevision,
      expectedPolicyEpoch: h.owner.policyEpoch,
      botId: 'bot-researcher',
      skillChanges: [],
      toolChanges: [{ toolId: 'send', mode: 'allow' }],
      locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
    });
    expect(elevateSend.ok).toBe(false);
    if (!elevateSend.ok) {
      expect(elevateSend.httpStatus).toBe(403);
      expect(elevateSend.error.code).toBe('FORBIDDEN');
    }

    const elevateWrite = await h.service.patchBotAccess(h.owner, {
      operationId: 'op-escalate-write',
      space: BUYCN_SPACE,
      expectedRevision: enableSkill.data.permissionRevision,
      expectedPermissionRevision: enableSkill.data.permissionRevision,
      expectedPolicyEpoch: h.owner.policyEpoch,
      botId: 'bot-researcher',
      skillChanges: [],
      toolChanges: [{ toolId: 'write', mode: 'allow' }],
      locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
    });
    expect(elevateWrite.ok).toBe(false);
    if (!elevateWrite.ok) {
      expect(elevateWrite.httpStatus).toBe(403);
      expect(elevateWrite.error.code).toBe('FORBIDDEN');
    }

    // 5. Attempting to inject unauthorized location fails 403 and does not mutate state.
    const addSecretSpace = await h.service.patchBotAccess(h.owner, {
      operationId: 'op-escalate-space',
      space: BUYCN_SPACE,
      expectedRevision: enableSkill.data.permissionRevision,
      expectedPermissionRevision: enableSkill.data.permissionRevision,
      expectedPolicyEpoch: h.owner.policyEpoch,
      botId: 'bot-researcher',
      skillChanges: [],
      toolChanges: [],
      locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, SECRET_SPACE],
    });
    expect(addSecretSpace.ok).toBe(false);
    if (!addSecretSpace.ok) {
      expect(addSecretSpace.httpStatus).toBe(403);
    }

    // 6. Attempting to sneak `effectiveGrantIds` in PATCH body is rejected with 400 VALIDATION_ERROR.
    const sneakyGrants = await h.service.patchBotAccess(h.owner, {
      operationId: 'op-sneaky-grants',
      space: BUYCN_SPACE,
      expectedRevision: enableSkill.data.permissionRevision,
      expectedPermissionRevision: enableSkill.data.permissionRevision,
      expectedPolicyEpoch: h.owner.policyEpoch,
      botId: 'bot-researcher',
      skillChanges: [],
      toolChanges: [],
      locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE],
      effectiveGrantIds: ['grant:tool:send'],
    });
    expect(sneakyGrants.ok).toBe(false);
    if (!sneakyGrants.ok) {
      expect(sneakyGrants.httpStatus).toBe(400);
      expect(sneakyGrants.error.code).toBe('VALIDATION_ERROR');
    }

    // 7. Structure-only bot copy transfers 0 grants (`copiedGrantsCount === 0`, `addedGrantIds === []`).
    const copied = await h.service.copyBotAccessStructureOnly(h.owner, {
      sourceBotId: 'bot-researcher',
      targetBotId: 'bot-researcher-copy',
    });
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;
    expect(copied.data.copiedGrantsCount).toBe(0);
    expect(copied.data.effectiveGrantIds).toEqual([]);
    expect(copied.data.addedGrantIds).toEqual([]);

    const copiedAccess = await h.service.getBotAccess(h.owner, {
      botId: 'bot-researcher-copy',
    });
    expect(copiedAccess.ok).toBe(true);
    if (!copiedAccess.ok) return;
    expect(copiedAccess.data.effectiveGrantIds).toEqual([]);
    expect(copiedAccess.data.locations).toEqual([]);
    expect(copiedAccess.data.skills.every((s) => s.enabled === false)).toBe(true);
    expect(copiedAccess.data.tools.every((t) => t.mode === 'deny')).toBe(true);

    // Executing ANY tool on the copied bot is denied 403 with audit.
    const execOnCopy = await evaluateEffectiveToolAccess(
      {
        service: h.service,
        actor: h.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.thread.tool.attachment',
      },
      'bot-researcher-copy',
      'attachment',
    );
    expect(execOnCopy.ok).toBe(false);
    if (!execOnCopy.ok) {
      expect(execOnCopy.httpStatus).toBe(403);
    }
  });

  it('enforces real-time evaluateEffectiveToolAccess: allow, single-use confirm, deny-overrides-confirm, and BotPolicyPort lifecycle block', async () => {
    const h = setupAccessHarness({ withDirectoryBotPolicy: true });
    h.directoryStore!.seedBot({
      botId: 'bot-researcher',
      tenantId: h.owner.tenantId,
      ownerActorId: h.owner.actorId,
      space: BUYCN_SPACE,
      allowedSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
      name: '研究员',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: h.owner.policyEpoch,
    });

    // 1. `attachment` = allow -> passes without confirmation.
    const allowRes = await evaluateEffectiveToolAccess(
      {
        service: h.service,
        actor: h.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.thread.tool.attachment',
      },
      'bot-researcher',
      'attachment',
    );
    expect(allowRes.ok).toBe(true);
    if (allowRes.ok) {
      expect(allowRes.data.effectiveMode).toBe('allow');
      expect(allowRes.data.confirmationConsumed).toBe(false);
    }

    // 2. `write` = confirm -> missing confirmation fails 403 with denial audit.
    const missingConfirm = await evaluateEffectiveToolAccess(
      {
        service: h.service,
        actor: h.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.evidence.artifact.create',
        targetResourceId: 'msg-1',
      },
      'bot-researcher',
      'write',
    );
    expect(missingConfirm.ok).toBe(false);
    if (!missingConfirm.ok) {
      expect(missingConfirm.httpStatus).toBe(403);
      expect(missingConfirm.error.details?.requiresConfirmation).toBe(true);
      expect(typeof missingConfirm.error.details?.denialAuditId).toBe('string');
    }

    // 3. `write` = confirm with mismatched space or expired token -> denied 403.
    const mismatchedSpaceConf: Wb30ActionConfirmation = {
      confirmationId: 'conf-mismatch-1',
      actionId: 'act-1',
      actorId: h.owner.actorId,
      botId: 'bot-researcher',
      toolId: 'write',
      space: OPCORBIT_SPACE,
      confirmed: true,
      confirmedAt: h.host.clock.nowIso(),
      permissionRevision: 'perm-v1',
    };
    const mismatchRes = await evaluateEffectiveToolAccess(
      {
        service: h.service,
        actor: h.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.evidence.artifact.create',
      },
      'bot-researcher',
      'write',
      mismatchedSpaceConf,
    );
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.httpStatus).toBe(403);
    }

    // 4. `write` = confirm with valid single-action confirmation -> succeeds ONCE and consumes token!
    const validConfirmation: Wb30ActionConfirmation = {
      confirmationId: 'conf-single-use-1',
      actionId: 'act-save-1',
      actorId: h.owner.actorId,
      botId: 'bot-researcher',
      toolId: 'write',
      space: BUYCN_SPACE,
      confirmed: true,
      confirmedAt: h.host.clock.nowIso(),
      permissionRevision: 'perm-v1',
      targetFingerprint: 'msg-1',
    };
    const firstConfirmExec = await evaluateEffectiveToolAccess(
      {
        service: h.service,
        actor: h.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.evidence.artifact.create',
        targetResourceId: 'msg-1',
      },
      'bot-researcher',
      'write',
      validConfirmation,
    );
    expect(firstConfirmExec.ok).toBe(true);
    if (firstConfirmExec.ok) {
      expect(firstConfirmExec.data.effectiveMode).toBe('confirm');
      expect(firstConfirmExec.data.confirmationConsumed).toBe(true);
      expect(firstConfirmExec.data.confirmationId).toBe('conf-single-use-1');
    }

    // 5. Reusing the exact same confirmationId for a second action MUST BE DENIED 403 (even after restart!).
    const restarted = setupAccessHarness({
      snapshot: h.host.serializeSnapshot(),
      withDirectoryBotPolicy: true,
    });
    const replayConfirmExec = await evaluateEffectiveToolAccess(
      {
        service: restarted.service,
        actor: restarted.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.evidence.artifact.create',
        targetResourceId: 'msg-2',
      },
      'bot-researcher',
      'write',
      {
        ...validConfirmation,
        actionId: 'act-save-2',
        targetFingerprint: 'msg-2',
      },
    );
    expect(replayConfirmExec.ok).toBe(false);
    if (!replayConfirmExec.ok) {
      expect(replayConfirmExec.httpStatus).toBe(403);
      expect(replayConfirmExec.error.details?.confirmationAlreadyConsumed).toBe(
        true,
      );
    }

    // 6. DENY ALWAYS WINS even when a fresh, valid `confirmed: true` confirmation is passed!
    // (a) Bot-level deny on `send`:
    const sendWithConfirm = await evaluateEffectiveToolAccess(
      {
        service: h.service,
        actor: h.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.thread.tool.send',
      },
      'bot-researcher',
      'send',
      {
        confirmationId: 'conf-try-override-deny-1',
        actionId: 'act-send-1',
        actorId: h.owner.actorId,
        botId: 'bot-researcher',
        toolId: 'send',
        space: BUYCN_SPACE,
        confirmed: true,
        confirmedAt: h.host.clock.nowIso(),
      },
    );
    expect(sendWithConfirm.ok).toBe(false);
    if (!sendWithConfirm.ok) {
      expect(sendWithConfirm.httpStatus).toBe(403);
      expect(sendWithConfirm.error.details?.effectiveMode).toBe('deny');
    }

    // (b) Project policy tightens `write` to `deny` while bot still has `write: confirm` -> deny wins!
    h.accessStore.setProjectPolicy({
      tenantId: h.owner.tenantId,
      space: BUYCN_SPACE,
      toolModes: {
        attachment: 'allow',
        web: 'allow',
        write: 'deny',
        send: 'deny',
      },
    });
    const projDenyWithConfirm = await evaluateEffectiveToolAccess(
      {
        service: h.service,
        actor: h.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.evidence.artifact.create',
      },
      'bot-researcher',
      'write',
      {
        confirmationId: 'conf-try-override-proj-deny',
        actionId: 'act-write-proj-deny',
        actorId: h.owner.actorId,
        botId: 'bot-researcher',
        toolId: 'write',
        space: BUYCN_SPACE,
        confirmed: true,
        confirmedAt: h.host.clock.nowIso(),
      },
    );
    expect(projDenyWithConfirm.ok).toBe(false);
    if (!projDenyWithConfirm.ok) {
      expect(projDenyWithConfirm.httpStatus).toBe(403);
      expect(projDenyWithConfirm.error.details?.deniedByLayers).toContain(
        'project_policy',
      );
    }

    // 7. Pausing the bot in A4 Directory immediately blocks even `attachment: allow` via BotPolicyPort!
    const pauseRes = await h.directoryService!.pauseBot(h.owner, {
      operationId: 'op-pause-bot-researcher',
      space: BUYCN_SPACE,
      expectedRevision: 'botrev-1',
      expectedPolicyEpoch: h.owner.policyEpoch,
      botId: 'bot-researcher',
      reason: 'security pause',
    });
    expect(pauseRes.ok).toBe(true);

    const execAfterPause = await evaluateEffectiveToolAccess(
      {
        service: h.service,
        actor: h.owner,
        space: BUYCN_SPACE,
        actionName: 'wb30.thread.tool.attachment',
      },
      'bot-researcher',
      'attachment',
    );
    expect(execAfterPause.ok).toBe(false);
    if (!execAfterPause.ok) {
      expect(execAfterPause.httpStatus).toBe(403);
    }

    // 8. Standalone inline evaluation fails closed without service/store and denies when any layer denies.
    const inlineDeny = await evaluateEffectiveToolAccess(
      {
        actor: h.owner,
        space: BUYCN_SPACE,
        subjectToolModes: { write: 'allow' },
        projectToolModes: { write: 'deny' },
        botToolModes: { write: 'allow' },
        auditStore: h.host.auditStore,
        clock: h.host.clock,
      },
      'bot-inline',
      'write',
    );
    expect(inlineDeny.ok).toBe(false);
    if (!inlineDeny.ok) {
      expect(inlineDeny.httpStatus).toBe(403);
      expect(inlineDeny.error.details?.deniedByLayers).toEqual(['project_policy']);
    }
  });

  it('supports B10-denied artifact save gate with 403/404, verifiable project denial audit, and zero side effects', async () => {
    const h = setupAccessHarness();

    // Simulated A3 artifact vault guarded strictly by `evaluateEffectiveToolAccess`.
    const persistedArtifacts: { id: string; projectId: string }[] = [];
    let sentInvites = 0;

    async function guardedSaveProjectArtifact(input: {
      actor: Wb30ActorContext;
      botId: string;
      targetProjectId: string;
      operationId: string;
      confirmation?: Wb30ActionConfirmation | null;
    }) {
      const gate = await evaluateEffectiveToolAccess(
        {
          service: h.service,
          actor: input.actor,
          space: { kind: 'project', projectId: input.targetProjectId },
          operationId: input.operationId,
          actionName: 'save-project-artifact',
          targetResourceId: 'msg-proposal-1',
        },
        input.botId,
        'write',
        input.confirmation,
      );
      if (!gate.ok) {
        return gate;
      }
      const artifact = {
        id: `art-${persistedArtifacts.length + 1}`,
        projectId: input.targetProjectId,
      };
      persistedArtifacts.push(artifact);
      return { ok: true as const, httpStatus: 201 as const, data: artifact };
    }

    // Case A (B10-denied · 403): Server revokes write permission on `wb30-opcorbit` before artifact POST.
    h.accessStore.setProjectPolicy({
      tenantId: h.owner.tenantId,
      space: OPCORBIT_SPACE,
      toolModes: {
        attachment: 'allow',
        web: 'allow',
        write: 'deny',
        send: 'deny',
      },
    });

    const denied403 = await guardedSaveProjectArtifact({
      actor: h.owner,
      botId: 'bot-researcher',
      targetProjectId: 'wb30-opcorbit',
      operationId: 'op-b10-denied-403',
      confirmation: {
        confirmationId: 'conf-b10-denied',
        actionId: 'act-save-artifact',
        actorId: h.owner.actorId,
        botId: 'bot-researcher',
        toolId: 'write',
        space: OPCORBIT_SPACE,
        confirmed: true,
        confirmedAt: h.host.clock.nowIso(),
      },
    });

    expect(denied403.ok).toBe(false);
    if (!denied403.ok) {
      expect(denied403.httpStatus).toBe(403);
      expect(denied403.error.code).toBe('FORBIDDEN');
      expect(denied403.error.details).toMatchObject({
        actionName: 'save-project-artifact',
        deniedProjectId: 'wb30-opcorbit',
        deniedHttpStatus: 403,
      });
    }
    expect(persistedArtifacts).toHaveLength(0);
    expect(sentInvites).toBe(0);

    // Case B (B10-denied · 404): Cross-tenant / nonexistent bot returns 404 + audit + zero side effects.
    const denied404 = await guardedSaveProjectArtifact({
      actor: h.foreignTenant,
      botId: 'bot-researcher',
      targetProjectId: 'wb30-opcorbit',
      operationId: 'op-b10-denied-404',
    });
    expect(denied404.ok).toBe(false);
    if (!denied404.ok) {
      expect(denied404.httpStatus).toBe(404);
      expect(denied404.error.code).toBe('NOT_FOUND');
    }
    expect(persistedArtifacts).toHaveLength(0);
    expect(sentInvites).toBe(0);

    // Case C (B10-denied · actor revoked server-side): returns 403 ACTOR_REVOKED + audit + zero side effects.
    h.host.revokeActor(h.member.tenantId, h.member.actorId, 'Role revoked for B10-denied');
    const deniedRevoked = await guardedSaveProjectArtifact({
      actor: h.member,
      botId: 'bot-researcher',
      targetProjectId: 'wb30-opcorbit',
      operationId: 'op-b10-denied-revoked',
    });
    expect(deniedRevoked.ok).toBe(false);
    if (!deniedRevoked.ok) {
      expect(deniedRevoked.httpStatus).toBe(403);
      expect(deniedRevoked.error.code).toBe('ACTOR_REVOKED');
    }
    expect(persistedArtifacts).toHaveLength(0);
    expect(sentInvites).toBe(0);

    // Verify verifiable denial audit entries in BOTH `GET /bots/:id/access/audit` and core `wb30_audit`.
    const botAudit = await h.service.getBotAccessAudit(h.owner, {
      botId: 'bot-researcher',
      space: OPCORBIT_SPACE,
    });
    expect(botAudit.ok).toBe(true);
    if (!botAudit.ok) return;
    expect(botAudit.data.entries.some((e) =>
      e.eventKind === 'tool_access_denied' &&
      e.outcome === 'denied' &&
      e.httpStatus === 403 &&
      e.actionName === 'save-project-artifact' &&
      e.toolId === 'write',
    )).toBe(true);

    const coreAuditsMain = await h.host.auditStore.listByTenant(h.owner.tenantId, {
      action: 'save-project-artifact',
    });
    expect(coreAuditsMain.length).toBeGreaterThanOrEqual(2);
    expect(coreAuditsMain.every((a) => a.outcome === 'denied')).toBe(true);
    expect(coreAuditsMain[0]?.metadata).toMatchObject({
      deniedProjectId: 'wb30-opcorbit',
      deniedHttpStatus: 403,
      actionName: 'save-project-artifact',
    });

    const coreAuditsForeign = await h.host.auditStore.listByTenant(
      h.foreignTenant.tenantId,
      { action: 'save-project-artifact' },
    );
    expect(coreAuditsForeign).toHaveLength(1);
    expect(coreAuditsForeign[0]?.errorCode).toBe('NOT_FOUND');
  });

  it('passes the mandatory 7-check security, concurrency, isolation, revocation & restart suite', async () => {
    const modeSequence = ['confirm', 'deny', 'allow'] as const;

    function createAccessSuiteScenario(
      existingSnapshot?: string,
      priorMutations = 0,
    ): Wb30SecuritySuiteScenario {
      const host = createInMemoryWb30CoreHost({ snapshot: existingSnapshot });
      const accessStore = new InMemoryAccessStore();
      host.registerTransactionalSlice(accessStore);

      const authorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-alpha',
      });
      const unauthorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-forbidden',
      });

      const ownerActor: Wb30ActorContext = Object.freeze({
        tenantId: 'tenant-1',
        actorId: 'actor-owner',
        role: 'owner',
        deploymentId: 'dep-local-1',
        bootGeneration: 1,
        policyEpoch: 1,
        controlEpoch: 1,
      });
      const secondWriterActor: Wb30ActorContext = Object.freeze({
        tenantId: 'tenant-1',
        actorId: 'actor-member',
        role: 'member',
        deploymentId: 'dep-local-1',
        bootGeneration: 1,
        policyEpoch: 1,
        controlEpoch: 1,
      });
      const readOnlyActor: Wb30ActorContext = Object.freeze({
        tenantId: 'tenant-1',
        actorId: 'actor-readonly',
        role: 'readonly',
        deploymentId: 'dep-local-1',
        bootGeneration: 1,
        policyEpoch: 1,
        controlEpoch: 1,
      });
      const reviewerActor: Wb30ActorContext = Object.freeze({
        tenantId: 'tenant-1',
        actorId: 'actor-reviewer',
        role: 'reviewer',
        deploymentId: 'dep-local-1',
        bootGeneration: 1,
        policyEpoch: 1,
        controlEpoch: 1,
      });
      const foreignTenantActor: Wb30ActorContext = Object.freeze({
        tenantId: 'tenant-2',
        actorId: 'actor-foreign',
        role: 'owner',
        deploymentId: 'dep-local-1',
        bootGeneration: 1,
        policyEpoch: 1,
        controlEpoch: 1,
      });

      if (!existingSnapshot) {
        host.grantActor(ownerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(reviewerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-alpha'] });

        for (const a of [ownerActor, secondWriterActor, readOnlyActor, reviewerActor]) {
          accessStore.setSubjectPolicy({
            tenantId: a.tenantId,
            actorId: a.actorId,
            toolModes: { attachment: 'allow', web: 'allow', write: 'allow' },
          });
        }
        accessStore.setProjectPolicy({
          tenantId: ownerActor.tenantId,
          space: authorizedProjectSpace,
          toolModes: { attachment: 'allow', web: 'allow', write: 'confirm' },
        });
        accessStore.seedBotAccess({
          botId: 'bot-suite',
          tenantId: ownerActor.tenantId,
          ownerActorId: ownerActor.actorId,
          permissionVersion: 1,
          permissionRevision: 'perm-v1',
          policyEpoch: 1,
          skills: [
            { skillId: 'verify', label: '资料核查', enabled: true, editable: true },
          ],
          tools: [
            {
              toolId: 'attachment',
              label: '读取附件',
              mode: 'allow',
              ceilingMode: 'allow',
              requiresWriteRole: false,
            },
            {
              toolId: 'web',
              label: '联网查证',
              mode: 'confirm',
              ceilingMode: 'allow',
              requiresWriteRole: false,
            },
            {
              toolId: 'write',
              label: '写入项目文件',
              mode: 'confirm',
              ceilingMode: 'confirm',
              requiresWriteRole: true,
            },
          ],
          locations: [authorizedProjectSpace],
        });
      }

      const valueByRev = new Map<string, string>();
      const service: AccessService = createAccessService({
        authorize: host.authorizeActor,
        operationStore: host.operationStore,
        auditStore: host.auditStore,
        outboxStore: host.outboxStore,
        clock: host.clock,
        transactionRunner: host.transactionRunner,
        store: accessStore,
      });

      let mutationCount = priorMutations;
      let latestValue = 'initial';

      return {
        ownerActor,
        secondWriterActor,
        readOnlyActor,
        reviewerActor,
        foreignTenantActor,
        unauthorizedProjectSpace,
        authorizedProjectSpace,

        async write({ actor, cmd, value }) {
          const isTampered = value === 'tampered-val';
          const modeIdx = isTampered
            ? 2
            : Math.abs(
                Array.from(value).reduce((acc, ch, idx) => acc + ch.charCodeAt(0) * (idx + 1), 0),
              ) % 2;
          const targetMode = modeSequence[modeIdx] ?? 'confirm';

          const res = await service.patchBotAccess(actor, {
            ...cmd,
            botId: 'bot-suite',
            expectedPermissionRevision: cmd.expectedRevision ?? 'perm-v1',
            skillChanges: [{ skillId: 'verify', enabled: !isTampered }],
            toolChanges: [{ toolId: 'web', mode: targetMode }],
            locationSpaces: [cmd.space],
          });

          if (!res.ok) {
            return res;
          }

          if (!res.replayed) {
            mutationCount += 1;
            latestValue = value;
            valueByRev.set(res.data.permissionRevision, value);
          }

          return {
            ok: true,
            httpStatus: res.httpStatus,
            replayed: res.replayed,
            data: Object.freeze({
              receipt: res.data.receipt,
              value: valueByRev.get(res.data.permissionRevision) ?? value,
            }),
          };
        },

        async readCurrentState() {
          const current = await accessStore.getBotAccess(
            ownerActor.tenantId,
            'bot-suite',
          );
          return Object.freeze({
            revision: current?.permissionRevision ?? 'perm-v1',
            value: latestValue,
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
          return createAccessSuiteScenario(
            host.serializeSnapshot(),
            mutationCount,
          );
        },
      };
    }

    const report = await runWb30CoreSecurityAndConcurrencySuite(
      () => createAccessSuiteScenario(),
      { throwOnFailure: true },
    );

    expect(report.allPassed).toBe(true);
    expect(report.checks).toHaveLength(7);
    expect(report.checks.every((c) => c.passed)).toBe(true);
  });

  it('guarantees atomic tx rollback, cross-space audit isolation, router collision-freedom, prototype-pollution defense, append-only DDL & commercial isolation', async () => {
    // 1. Atomic transaction rollback: crash during appendAudit rolls back bot access & operations cleanly.
    {
      const host = createInMemoryWb30CoreHost();
      const baseStore = new InMemoryAccessStore();
      host.registerTransactionalSlice(baseStore);

      const owner = makeActor();
      host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
      baseStore.setSubjectPolicy({
        tenantId: owner.tenantId,
        actorId: owner.actorId,
        toolModes: { write: 'allow' },
      });
      baseStore.setProjectPolicy({
        tenantId: owner.tenantId,
        space: BUYCN_SPACE,
        toolModes: { write: 'confirm' },
      });
      baseStore.seedBotAccess({
        botId: 'bot-rollback',
        tenantId: owner.tenantId,
        ownerActorId: owner.actorId,
        policyEpoch: owner.policyEpoch,
        skills: [],
        tools: [
          {
            toolId: 'write',
            label: '写入项目文件',
            mode: 'confirm',
            ceilingMode: 'confirm',
            requiresWriteRole: true,
          },
        ],
        locations: [BUYCN_SPACE],
      });

      const crashingStore: typeof baseStore = Object.assign(
        Object.create(Object.getPrototypeOf(baseStore)),
        baseStore,
        {
          getBotAccess: baseStore.getBotAccess.bind(baseStore),
          saveBotAccess: baseStore.saveBotAccess.bind(baseStore),
          getSubjectPolicy: baseStore.getSubjectPolicy.bind(baseStore),
          getProjectPolicy: baseStore.getProjectPolicy.bind(baseStore),
          listAudits: baseStore.listAudits.bind(baseStore),
          tryConsumeConfirmation: baseStore.tryConsumeConfirmation.bind(baseStore),
          appendAudit: async () => {
            throw new Error('simulated_audit_disk_fault');
          },
        },
      );

      const service = createAccessService({
        authorize: host.authorizeActor,
        operationStore: host.operationStore,
        auditStore: host.auditStore,
        outboxStore: host.outboxStore,
        clock: host.clock,
        transactionRunner: host.transactionRunner,
        store: crashingStore,
      });

      await expect(
        service.patchBotAccess(owner, {
          operationId: 'op-crash-rollback',
          space: BUYCN_SPACE,
          expectedRevision: 'perm-v1',
          expectedPermissionRevision: 'perm-v1',
          expectedPolicyEpoch: owner.policyEpoch,
          botId: 'bot-rollback',
          skillChanges: [],
          toolChanges: [{ toolId: 'write', mode: 'deny' }],
          locationSpaces: [BUYCN_SPACE],
        }),
      ).rejects.toThrow('simulated_audit_disk_fault');

      // Bot revision & tool mode rolled back atomically!
      const afterCrash = await baseStore.getBotAccess(
        owner.tenantId,
        'bot-rollback',
      );
      expect(afterCrash?.permissionRevision).toBe('perm-v1');
      expect(afterCrash?.tools[0]?.mode).toBe('confirm');
      const opLookup = await host.lookupOperation(owner, 'op-crash-rollback');
      expect(opLookup.ok && opLookup.data.state).toBe('unknown');
    }

    // 2. Cross-space & cross-actor audit isolation + router dispatch + prototype pollution + zero GET side effects.
    {
      const h = setupAccessHarness({ withDirectoryBotPolicy: true });
      h.directoryStore!.seedBot({
        botId: 'bot-researcher',
        tenantId: h.owner.tenantId,
        ownerActorId: h.owner.actorId,
        space: BUYCN_SPACE,
        allowedSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
        name: '研究员',
        lifecycle: 'active',
        runtime: 'idle',
        policyEpoch: h.owner.policyEpoch,
      });
      const limitedMember = makeActor({
        actorId: 'actor-limited',
        role: 'member',
      });
      h.host.grantActor(limitedMember, { allowedProjectIds: ['proj-buycn'] });
      h.accessStore.setSubjectPolicy({
        tenantId: limitedMember.tenantId,
        actorId: limitedMember.actorId,
        toolModes: { attachment: 'allow', web: 'allow', write: 'allow', send: 'deny' },
      });

      // Owner writes one audit in personal space and one in wb30-opcorbit (both inaccessible to limitedMember).
      const personalPatch = await h.service.patchBotAccess(h.owner, {
        operationId: 'op-iso-personal',
        space: PERSONAL_SPACE,
        expectedRevision: 'perm-v1',
        expectedPermissionRevision: 'perm-v1',
        expectedPolicyEpoch: h.owner.policyEpoch,
        botId: 'bot-researcher',
        skillChanges: [{ skillId: 'verify', enabled: false }],
        toolChanges: [],
        locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
      });
      expect(personalPatch.ok).toBe(true);

      const buycnPatch = await h.service.patchBotAccess(h.owner, {
        operationId: 'op-iso-buycn',
        space: BUYCN_SPACE,
        expectedRevision: 'perm-v2',
        expectedPermissionRevision: 'perm-v2',
        expectedPolicyEpoch: h.owner.policyEpoch,
        botId: 'bot-researcher',
        skillChanges: [{ skillId: 'verify', enabled: true }],
        toolChanges: [],
        locationSpaces: [PERSONAL_SPACE, BUYCN_SPACE, OPCORBIT_SPACE],
      });
      expect(buycnPatch.ok).toBe(true);

      // limitedMember sees ONLY proj-buycn audit, NEVER personal space audit!
      const limitedAudit = await dispatchRoute<AccessAuditResult>(
        h.host.router,
        limitedMember,
        'GET',
        '/api/plane1/ip01/wb30/bots/bot-researcher/access/audit',
      );
      expect(limitedAudit.ok).toBe(true);
      if (limitedAudit.ok) {
        expect(limitedAudit.data.entries).toHaveLength(1);
        expect(limitedAudit.data.entries[0]?.space).toEqual(BUYCN_SPACE);
      }

      // Prototype-pollution payload rejected at route layer with 400 VALIDATION_ERROR.
      const polluted = JSON.parse(
        '{"operationId":"op-proto","space":{"kind":"project","projectId":"proj-buycn"},"expectedRevision":"perm-v3","expectedPolicyEpoch":2,"skillChanges":[],"toolChanges":[],"__proto__":{"polluted":true}}',
      ) as unknown;
      const protoRes = await dispatchRoute(
        h.host.router,
        h.owner,
        'PATCH',
        '/api/plane1/ip01/wb30/bots/bot-researcher/access',
        { body: polluted },
      );
      expect(protoRes.ok).toBe(false);
      if (!protoRes.ok) {
        expect(protoRes.httpStatus).toBe(400);
        expect(protoRes.error.code).toBe('VALIDATION_ERROR');
      }

      // Verify all 3 routes registered with zero collision alongside directory routes.
      expect(h.host.router.has('GET', WB30_ACCESS_ROUTES.getBotAccess)).toBe(true);
      expect(h.host.router.has('PATCH', WB30_ACCESS_ROUTES.patchBotAccess)).toBe(true);
      expect(h.host.router.has('GET', WB30_ACCESS_ROUTES.getBotAccessAudit)).toBe(true);
      expect(h.host.executor.realModelCalls).toBe(0);
    }

    // 3. Static append-only DDL check on `src/wb30/access/schema.sql`.
    {
      const sql = fs.readFileSync(path.join(ACCESS_SRC_DIR, 'schema.sql'), 'utf8');
      expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_bot_access\b/i);
      expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_bot_access_audit\b/i);
      expect(sql).not.toMatch(/\b(DROP\s+TABLE|TRUNCATE\s+TABLE|ALTER\s+TABLE|DELETE\s+FROM)\b/i);
    }

    // 4. Static commercial isolation check: runtime access slice never imports features/app,
    //    and AccessPanel.tsx never imports packages/plane1-*.
    {
      const accessFiles = fs
        .readdirSync(ACCESS_SRC_DIR)
        .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
      for (const file of accessFiles) {
        const content = fs.readFileSync(path.join(ACCESS_SRC_DIR, file), 'utf8');
        expect(content).not.toMatch(/from\s+['"][^'"]*(features\/|app\/)/);
      }

      const accessPanelPath = path.join(
        REPO_ROOT,
        'features/administration/wb30/profile/AccessPanel.tsx',
      );
      if (fs.existsSync(accessPanelPath)) {
        const panelContent = fs.readFileSync(accessPanelPath, 'utf8');
        expect(panelContent).not.toMatch(/from\s+['"][^'"]*(packages\/plane1-|@opcorbit\/plane1-)/);
      }
    }
  });
});
