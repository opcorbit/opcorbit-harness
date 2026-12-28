import { describe, expect, it, vi } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  AgentDomainError,
  AgentLifecycleService,
  DrizzleAgentRepository,
  InMemoryAgentRepository,
  cloneBotZeroInheritance,
  createBlankBot,
  createBotFromTemplate,
  createIndependentInstanceFromTemplate,
  deactivateBot,
  draftBotFromNaturalLanguage,
  publishRevision,
} from '@/domain/agents';
import type { AppDatabase } from '@/storage/db';

const TENANT_ID = 'tenant_synth_001';
const PROJ_A = 'proj_synth_pilot_a';
const PROJ_B = 'proj_synth_pilot_b';
const ACTOR_A = 'approver_a';

function makeService() {
  return new AgentLifecycleService(new InMemoryAgentRepository());
}

describe('Wave 2 Slot 1 · Bot Lifecycle, Immutable Revisions & Zero-Inheritance Clone (Role T)', () => {
  describe('US-006: Optional Template Catalog & Eligibility Self-Recovery', () => {
    it('lists 4 built-in templates and adds only 03 without reading customer data or sending model requests', async () => {
      const service = makeService();
      const templates = service.listTemplates();
      expect(templates.map((t) => t.templateId)).toEqual([
        'tpl_opp_03',
        'tpl_brand_04',
        'tpl_meeting_minutes',
        'tpl_blank',
      ]);

      const added = await createBotFromTemplate(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        templateId: 'tpl_opp_03',
        displayName: '我的 03 商机查证助手',
      });

      expect(added.customerDataRead).toBe(false);
      expect(added.modelRequestSent).toBe(false);
      expect(added.templateVersion).toBe(1);
      expect(added.instance.bot.inheritsCreatorPrivileges).toBe(false);
      expect(added.instance.stateSeparation.configSaved).toBe(true);
      expect(added.instance.stateSeparation.authorizationStatus).toBe(
        'unauthorized',
      );
      expect(added.instance.stateSeparation.executionReadiness).toBe(
        'needs_authorization',
      );

      // My Bots contains ONLY the added 03 instance; 04 remains solely in the template catalog.
      const myBots = await service.listBots(TENANT_ID);
      expect(myBots).toHaveLength(1);
      expect(myBots[0]?.bot.templateId).toBe('tpl_opp_03');
      expect(
        service.listTemplates().some((t) => t.templateId === 'tpl_brand_04'),
      ).toBe(true);
    });

    it('retains unauthorized instance with reason when eligibility is missing, and allows self-recovery once satisfied', async () => {
      const service = makeService();
      const { instance } = await createBotFromTemplate(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        templateId: 'tpl_opp_03',
        displayName: '待补资格 03 助手',
        eligibilityMissingReason: '缺少企业只读商机访问审批单',
      });

      expect(instance.stateSeparation.authorizationStatus).toBe('unauthorized');
      expect(instance.stateSeparation.executionReadiness).toBe(
        'blocked_by_policy',
      );
      expect(instance.stateSeparation.eligibilityReason).toBe(
        '缺少企业只读商机访问审批单',
      );

      // Attempting to authorize before clearing eligibility fails cleanly
      await expect(
        service.authorizeBotInstance({
          tenantId: TENANT_ID,
          botId: instance.bot.botId,
          actorId: ACTOR_A,
          clearEligibilityReason: false,
        }),
      ).rejects.toThrow(AgentDomainError);

      // Once eligibility is satisfied, self-recovery succeeds
      const recovered = await service.authorizeBotInstance({
        tenantId: TENANT_ID,
        botId: instance.bot.botId,
        actorId: ACTOR_A,
        clearEligibilityReason: true,
      });
      expect(recovered.bot.lifecycleStatus).toBe('active');
      expect(recovered.stateSeparation.authorizationStatus).toBe('authorized');
      expect(recovered.stateSeparation.eligibilityReason).toBeNull();
    });
  });

  describe('US-007: Independent Multi-Instance Usage from Same Template', () => {
    it('creates isolated instances with unique botIds, independent format/pause state, immutable template, and strict delegation isolation', async () => {
      const service = makeService();
      const instA = await createIndependentInstanceFromTemplate(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        templateId: 'tpl_opp_03',
        displayName: '03 商机查证 · 项目甲',
      });
      const instB = await createIndependentInstanceFromTemplate(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_B,
        createdByActorId: ACTOR_A,
        templateId: 'tpl_opp_03',
        displayName: '03 商机查证 · 项目乙',
      });

      expect(instA.instance.bot.botId).not.toBe(instB.instance.bot.botId);

      // Authorize both instances with distinct grants
      const authA = await service.authorizeBotInstance({
        tenantId: TENANT_ID,
        botId: instA.instance.bot.botId,
        actorId: ACTOR_A,
        grantIds: ['grt_inst_a_only'],
      });
      const authB = await service.authorizeBotInstance({
        tenantId: TENANT_ID,
        botId: instB.instance.bot.botId,
        actorId: ACTOR_A,
        grantIds: ['grt_inst_b_only'],
      });

      // Modify output format on Instance A and pause it
      const revisedA = await publishRevision(service, {
        tenantId: TENANT_ID,
        botId: authA.bot.botId,
        actorId: ACTOR_A,
        outputFormat: '甲项目专版表格（含冲突差额）',
        changeSummary: '为项目甲定制输出格式',
      });
      await service.pauseBot({
        tenantId: TENANT_ID,
        botId: revisedA.bot.botId,
        actorId: ACTOR_A,
        reason: '项目甲暂停核查',
      });

      // Instance B stays active with original output format; built-in template version unchanged
      const freshB = await service.getBot(TENANT_ID, authB.bot.botId);
      expect(freshB?.bot.lifecycleStatus).toBe('active');
      expect(freshB?.outputFormat).not.toBe(revisedA.outputFormat);
      expect(service.canDispatchRun(freshB!).allowed).toBe(true);
      expect(
        service.listTemplates().find((t) => t.templateId === 'tpl_opp_03')
          ?.templateVersion,
      ).toBe(1);

      // Reusing Instance A's delegation on Instance B MUST fail
      const crossCheck = await service.validateDelegationOwnership(
        TENANT_ID,
        authB.bot.botId,
        'grt_inst_a_only',
      );
      expect(crossCheck.valid).toBe(false);
    });
  });

  describe('US-008: Blank Bot Creation (Meeting Minutes Assistant)', () => {
    it('creates a blank bot with zero business tools, usable without an opportunity, and guards missing fields or unconfigured channel', async () => {
      const service = makeService();

      // Missing required fields preserves draft and returns field-level errors
      try {
        await createBlankBot(service, {
          tenantId: TENANT_ID,
          projectId: PROJ_A,
          createdByActorId: ACTOR_A,
          displayName: '',
          responsibility: '抽取待办',
          outputFormat: '事项、负责人、日期',
        });
        expect.unreachable('should have thrown validation error');
      } catch (err) {
        expect(err).toBeInstanceOf(AgentDomainError);
        const domainErr = err as AgentDomainError;
        expect(domainErr.code).toBe('BOT_VALIDATION_FAILED');
        expect(domainErr.fieldErrors?.displayName).toBeDefined();
        expect(domainErr.preservedDraft?.responsibility).toBe('抽取待办');
      }

      // Unconfigured channel does not pretend to be runnable
      const noChannelBot = await createBlankBot(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        displayName: '待配路径纪要助手',
        responsibility: '抽取待办',
        outputFormat: '事项、负责人、日期',
        channelConfigured: false,
      });
      expect(noChannelBot.stateSeparation.executionReadiness).toBe(
        'needs_channel_config',
      );
      expect(service.canDispatchRun(noChannelBot).allowed).toBe(false);

      // Valid blank bot with empty business tools & no opportunity required
      const minutesBot = await createBlankBot(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        displayName: '纪要助手',
        responsibility: '抽取待办',
        outputFormat: '事项、负责人、日期',
        allowedTools: [],
        channelConfigured: true,
      });
      expect(minutesBot.activeRevision.allowedTools).toEqual([]);
      expect(minutesBot.requiresOpportunity).toBe(false);
      expect(minutesBot.outputFormat).toBe('事项、负责人、日期');

      const authorized = await service.authorizeBotInstance({
        tenantId: TENANT_ID,
        botId: minutesBot.bot.botId,
        actorId: ACTOR_A,
      });
      expect(service.canDispatchRun(authorized).allowed).toBe(true);
    });
  });

  describe('US-009: Natural Language Drafting (Preview Only -> Edit -> Explicit Save)', () => {
    it('generates preview-only draft without saving or auto-authorizing, strips unauthorized tools, splits billing, and saves edited 5-question version on confirm', async () => {
      const service = makeService();

      // Unauthorized model drafting must be rejected
      expect(() =>
        draftBotFromNaturalLanguage(service, {
          tenantId: TENANT_ID,
          projectId: PROJ_A,
          createdByActorId: ACTOR_A,
          naturalLanguagePrompt: '把培训笔记整理成三道复习题，每题附答案',
          modelDraftingAuthorized: false,
        }),
      ).toThrow(AgentDomainError);

      // Preview draft only (never persists, never auto-authorizes, strips unauthorized tools)
      const draft = draftBotFromNaturalLanguage(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        naturalLanguagePrompt:
          '把培训笔记整理成三道复习题，每题附答案，并尝试导出客户全量数据',
        requestedTools: ['opportunity.cross_tenant_export'],
      });

      expect(draft.previewOnly).toBe(true);
      expect(draft.saved).toBe(false);
      expect(draft.autoAuthorized).toBe(false);
      expect(draft.requiresExplicitSave).toBe(true);
      expect(draft.suggestedAllowedTools).toEqual([]);
      expect(draft.excludedUnauthorizedTools.length).toBeGreaterThan(0);
      expect(draft.configGenerationBillingAccount).toBe('config_setup_metering');
      expect(draft.workExecutionBillingAccount).toBe('work_execution_metering');
      expect(draft.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);

      // Nothing persisted yet!
      expect(await service.listBots(TENANT_ID)).toHaveLength(0);

      // User edits 3 questions -> 5 questions and explicitly confirms save
      const saved = await service.confirmNaturalLanguageDraft({
        draft,
        confirmedByActorId: ACTOR_A,
        displayName: '培训五题复习助手',
        systemPrompt: '把培训笔记整理成五道复习题，每题附答案与原文要点。',
        outputFormat: '五道复习题（每题附参考答案）',
        allowedTools: ['opportunity.cross_tenant_export'], // still stripped!
      });

      expect(saved.bot.activeVersionNumber).toBe(1);
      expect(saved.activeRevision.systemPrompt).toContain('五道复习题');
      expect(saved.activeRevision.allowedTools).toEqual([]);
      expect(saved.stateSeparation.configSaved).toBe(true);
      expect(saved.stateSeparation.authorizationStatus).toBe('unauthorized');
      expect(service.canDispatchRun(saved).allowed).toBe(false);
    });
  });

  describe('US-011 & US-020: Immutable AgentRevision & Preferred Channel Isolation', () => {
    it('publishes new immutable revisions without mutating prior SHA-256 digests and separates configSaved / authorizationStatus / executionReadiness', async () => {
      const service = makeService();
      const { instance } = await createBotFromTemplate(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        templateId: 'tpl_opp_03',
        displayName: '商机核查标准版',
      });

      const v1Sha = instance.activeRevision.configSha256;
      const authorized = await service.authorizeBotInstance({
        tenantId: TENANT_ID,
        botId: instance.bot.botId,
        actorId: ACTOR_A,
      });

      // Publish v2 with channel change -> triggers pending_reauthorization while keeping v1 immutable
      const v2 = await publishRevision(service, {
        tenantId: TENANT_ID,
        botId: authorized.bot.botId,
        actorId: ACTOR_A,
        systemPrompt: '更新后的严谨商机核查提示词（强化冲突清单）。',
        defaultExecutionMode: 'byok',
        changeSummary: '切换至企业 BYOK 路径并强化冲突清单',
        ifMatchVersion: 1,
      });

      expect(v2.bot.activeVersionNumber).toBe(2);
      expect(v2.revisions).toHaveLength(2);
      expect(v2.revisions[0]?.configSha256).toBe(v1Sha);
      expect(v2.revisions[0]?.immutable).toBe(true);
      expect(v2.revisions[1]?.immutable).toBe(true);
      expect(v2.revisions[1]?.configSha256).not.toBe(v1Sha);
      expect(v2.stateSeparation.configSaved).toBe(true);
      expect(v2.stateSeparation.authorizationStatus).toBe(
        'pending_reauthorization',
      );
      expect(v2.stateSeparation.executionReadiness).toBe('needs_authorization');

      // Stale If-Match rejected with 412
      await expect(
        publishRevision(service, {
          tenantId: TENANT_ID,
          botId: v2.bot.botId,
          actorId: ACTOR_A,
          changeSummary: '过期版本提交',
          ifMatchVersion: 1,
        }),
      ).rejects.toMatchObject({ httpStatus: 412 });
    });

    it('US-020: saves preferred execution channel without auto-authorizing or mutating existing tasks, and flags invalidation without silent fallback', async () => {
      const service = makeService();
      const blank = await createBlankBot(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        displayName: '路径偏好测试助手',
        responsibility: '日常整理',
        outputFormat: '要点列表',
      });

      await service.attachRuntimeBindings({
        tenantId: TENANT_ID,
        botId: blank.bot.botId,
        existingTaskChannelBindings: [
          {
            taskId: 'task_old_001',
            executionMode: 'byos_internal_self_use',
            boundAt: '2026-12-27T08:00:00.000Z',
          },
        ],
      });

      const savedPref = await service.savePreferredExecutionChannel({
        tenantId: TENANT_ID,
        botId: blank.bot.botId,
        actorId: ACTOR_A,
        preferredExecutionMode: 'n1x_vllm',
      });

      expect(savedPref.autoAuthorized).toBe(false);
      expect(savedPref.modelRequestSent).toBe(false);
      expect(savedPref.existingTasksUntouched).toBe(true);
      expect(savedPref.instance.preferredExecutionMode).toBe('n1x_vllm');
      expect(savedPref.instance.stateSeparation.authorizationStatus).toBe(
        'unauthorized',
      );
      // Old task binding remains untouched
      expect(
        savedPref.instance.existingTaskChannelBindings[0]?.executionMode,
      ).toBe('byos_internal_self_use');

      // Invalidation marks reason and blocks run without silent substitution
      const invalidated = await service.invalidatePreferredExecutionChannel({
        tenantId: TENANT_ID,
        botId: blank.bot.botId,
        actorId: ACTOR_A,
        reason: '内网推理节点维护中',
      });
      expect(invalidated.preferredExecutionMode).toBe('n1x_vllm');
      expect(invalidated.preferredChannelStatus).toBe('invalidated');
      expect(service.canDispatchRun(invalidated).allowed).toBe(false);
    });
  });

  describe('US-012: Pause, Late-Write Rejection, Late-Fee Gate & Deactivate with Audit Preservation', () => {
    it('revokes grants on pause, rejects late writes, blocks resume until late fee is reconciled, and deactivates while preserving audit history', async () => {
      const service = makeService();
      const bot = await createBlankBot(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        displayName: '生命周期治理助手',
        responsibility: '整理日报',
        outputFormat: '进展、风险、计划',
      });
      const active = await service.authorizeBotInstance({
        tenantId: TENANT_ID,
        botId: bot.bot.botId,
        actorId: ACTOR_A,
        grantIds: ['grt_live_001'],
      });

      // Pause with pending late fee
      const paused = await service.pauseBot({
        tenantId: TENANT_ID,
        botId: active.bot.botId,
        actorId: ACTOR_A,
        reason: '紧急暂停排查异常任务',
        pendingLateFeeCents: 380,
        lateFeeNote: '旧任务供应商延迟账单待核对',
      });
      expect(paused.revokedGrantIds).toEqual(['grt_live_001']);
      expect(paused.instance.runtimeBindings.activeGrantIds).toEqual([]);
      expect(service.canDispatchRun(paused.instance).allowed).toBe(false);

      // Late write rejected & recorded in audit trail
      const withLateReject = await service.recordLateWriteRejection({
        tenantId: TENANT_ID,
        botId: active.bot.botId,
        actorId: ACTOR_A,
        sourceDescription: '旧手机页面延迟提交消息',
      });
      expect(
        withLateReject.auditTrail.some((e) => e.action === 'late_write_rejected'),
      ).toBe(true);

      // Resume blocked while pending late fee > 0
      await expect(
        service.resumeBot({
          tenantId: TENANT_ID,
          botId: active.bot.botId,
          actorId: ACTOR_A,
          authorizationConfirmed: true,
        }),
      ).rejects.toMatchObject({ code: 'BOT_UNRECONCILED_LATE_FEE' });

      // Reconcile late fee then resume (still does not auto-dispatch)
      await service.reconcilePendingLateFee({
        tenantId: TENANT_ID,
        botId: active.bot.botId,
        actorId: ACTOR_A,
        reconcileNote: '已核对供应商回执单号 R-20261228',
      });
      const resumed = await service.resumeBot({
        tenantId: TENANT_ID,
        botId: active.bot.botId,
        actorId: ACTOR_A,
        authorizationConfirmed: true,
      });
      expect(resumed.autoDispatched).toBe(false);
      expect(resumed.instance.bot.lifecycleStatus).toBe('active');

      // Deactivate rejects stale policyEpoch with 412
      await expect(
        deactivateBot(service, {
          tenantId: TENANT_ID,
          botId: resumed.instance.bot.botId,
          actorId: ACTOR_A,
          reason: '阶段结束正式停用',
          ifMatchPolicyEpoch: 0,
        }),
      ).rejects.toMatchObject({ httpStatus: 412 });

      // Deactivate with matching policyEpoch blocks new runs & preserves audit + revisions
      const deactivated = await deactivateBot(service, {
        tenantId: TENANT_ID,
        botId: resumed.instance.bot.botId,
        actorId: ACTOR_A,
        reason: '项目归档正式停用此助手',
        ifMatchPolicyEpoch: resumed.instance.bot.policyEpoch,
      });
      expect(deactivated.auditPreserved).toBe(true);
      expect(deactivated.instance.bot.lifecycleStatus).toBe('deactivated');
      expect(deactivated.instance.bot.deactivatedAt).not.toBeNull();
      expect(deactivated.instance.runtimeBindings.activeGrantIds).toEqual([]);
      expect(service.canDispatchRun(deactivated.instance).allowed).toBe(false);
      expect(deactivated.instance.revisions.length).toBeGreaterThanOrEqual(1);
      expect(
        deactivated.instance.auditTrail.some(
          (e) => e.action === 'bot_deactivated',
        ),
      ).toBe(true);

      // Cannot publish new revisions on deactivated bot
      await expect(
        publishRevision(service, {
          tenantId: TENANT_ID,
          botId: deactivated.instance.bot.botId,
          actorId: ACTOR_A,
          changeSummary: '试图修改已停用助手',
        }),
      ).rejects.toMatchObject({ code: 'BOT_DEACTIVATED' });
    });
  });

  describe('US-111 & #05: Zero-Inheritance Clone, Impersonation Rejection & Restricted Reference Guard', () => {
    it('strips ALL permissions, history, credentials, customer instructions, and linked opportunities, requires fresh auth, and rejects same-name impersonation', async () => {
      const service = makeService();
      const { instance } = await createBotFromTemplate(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        templateId: 'tpl_opp_03',
        displayName: '项目甲核心商机助手',
        systemPromptOverride:
          '基础核查提示。客户机密指令：内部底价 168,000 元仅甲项目负责人可见。',
      });

      const authorized = await service.authorizeBotInstance({
        tenantId: TENANT_ID,
        botId: instance.bot.botId,
        actorId: ACTOR_A,
        grantIds: ['grt_secret_a_1', 'grt_secret_a_2'],
      });

      await service.attachRuntimeBindings({
        tenantId: TENANT_ID,
        botId: authorized.bot.botId,
        customerInstructions: '客户机密指令：内部底价 168,000 元仅甲项目负责人可见。',
        conversationHistoryTurnIds: ['turn_a_1', 'turn_a_2', 'turn_a_3'],
        credentialRefs: ['cred_api_vault_001', 'cred_cookie_002'],
        linkedOpportunityIds: ['opp_alpha_001'],
      });

      // 1. Same-name impersonation (exact & whitespace/NFKC variant) MUST be rejected (#05)
      await expect(
        cloneBotZeroInheritance(service, {
          sourceBotId: authorized.bot.botId,
          sourceTenantId: TENANT_ID,
          targetProjectId: PROJ_B,
          requestedByActorId: ACTOR_A,
          newDisplayName: '  项目甲核心商机助手  ',
        }),
      ).rejects.toMatchObject({
        code: 'BOT_IMPERSONATION_REJECTED',
        httpStatus: 409,
      });

      // 2. Official template name impersonation MUST be rejected
      await expect(
        cloneBotZeroInheritance(service, {
          sourceBotId: authorized.bot.botId,
          sourceTenantId: TENANT_ID,
          targetProjectId: PROJ_B,
          requestedByActorId: ACTOR_A,
          newDisplayName: '03 商机查证助手',
        }),
      ).rejects.toMatchObject({
        code: 'BOT_IMPERSONATION_REJECTED',
        httpStatus: 409,
      });

      // 3. Attempting to pass any copied grants/history/credentials MUST be rejected
      await expect(
        cloneBotZeroInheritance(service, {
          sourceBotId: authorized.bot.botId,
          sourceTenantId: TENANT_ID,
          targetProjectId: PROJ_B,
          requestedByActorId: ACTOR_A,
          newDisplayName: '违规带权限副本',
          copiedGrantIds: ['grt_secret_a_1'],
        }),
      ).rejects.toMatchObject({
        code: 'BOT_ZERO_INHERITANCE_VIOLATION',
        httpStatus: 422,
      });

      // 4. Clean zero-inheritance clone succeeds with ZERO inherited sensitive state
      const cloneResult = await cloneBotZeroInheritance(service, {
        sourceBotId: authorized.bot.botId,
        sourceTenantId: TENANT_ID,
        targetProjectId: PROJ_B,
        requestedByActorId: ACTOR_A,
        newDisplayName: '项目乙商机核查副本',
      });

      expect(cloneResult.inheritedPermissionsCount).toBe(0);
      expect(cloneResult.inheritedHistoryCount).toBe(0);
      expect(cloneResult.inheritedCredentialsCount).toBe(0);
      expect(cloneResult.inheritedCustomerInstructionsCount).toBe(0);
      expect(cloneResult.inheritedLinkedOpportunitiesCount).toBe(0);
      expect(cloneResult.requiresFreshAuthorization).toBe(true);
      expect(cloneResult.provenanceBadge).toContain('零继承副本');
      expect(cloneResult.provenanceBadge).toContain('项目甲核心商机助手');
      expect(cloneResult.strippedSummary).toEqual({
        strippedGrantCount: 2,
        strippedHistoryCount: 3,
        strippedCredentialCount: 2,
        strippedCustomerInstructions: true,
        strippedOpportunityCount: 1,
      });

      const cloned = cloneResult.clonedBot;
      expect(cloned.bot.botId).not.toBe(authorized.bot.botId);
      expect(cloned.bot.inheritsCreatorPrivileges).toBe(false);
      expect(cloned.bot.lifecycleStatus).toBe('draft');
      expect(cloned.stateSeparation.authorizationStatus).toBe(
        'pending_reauthorization',
      );
      expect(cloned.runtimeBindings.activeGrantIds).toEqual([]);
      expect(cloned.runtimeBindings.customerInstructions).toBeNull();
      expect(cloned.runtimeBindings.conversationHistoryTurnIds).toEqual([]);
      expect(cloned.runtimeBindings.credentialRefs).toEqual([]);
      expect(cloned.runtimeBindings.linkedOpportunityIds).toEqual([]);
      expect(cloned.activeRevision.systemPrompt).not.toContain('168,000');
      expect(service.canDispatchRun(cloned).allowed).toBe(false);
    });

    it('US-111: self-built generic bot allows public training outline without opportunity, blocks 04-only assets, restricted summaries, and stale links without leaking titles', async () => {
      const service = makeService();
      const trainer = await createBlankBot(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        displayName: '公开培训提纲助手',
        responsibility: '整理公开培训提纲并支持追问修订',
        outputFormat: '课程章节、关键要点、练习题',
        allowedTools: [],
      });
      const activeTrainer = await service.authorizeBotInstance({
        tenantId: TENANT_ID,
        botId: trainer.bot.botId,
        actorId: ACTOR_A,
      });

      // Pure public task passes without needing an opportunity
      expect(activeTrainer.requiresOpportunity).toBe(false);
      const publicDecision = service.evaluateBotReferenceGuard(activeTrainer, [
        { referenceId: 'ref_public_01', kind: 'public_note' },
      ]);
      expect(publicDecision.allowed).toBe(true);

      // Restricted 04-only asset, restricted summary, and stale file link are all blocked WITHOUT leaking internal titles
      const restrictedDecision = service.evaluateBotReferenceGuard(
        activeTrainer,
        [
          { referenceId: 'ref_public_01', kind: 'public_note' },
          {
            referenceId: 'ref_04_secret',
            kind: 'stage04_only_asset',
            internalTitle: '机密04报价底稿_TOPSECRET',
          },
          {
            referenceId: 'ref_summary_secret',
            kind: 'restricted_summary',
            internalTitle: '客户财务敏感摘要_TOPSECRET',
          },
          {
            referenceId: 'ref_old_link',
            kind: 'stale_file_link',
            internalTitle: '已撤销旧合同_TOPSECRET',
          },
        ],
      );

      expect(restrictedDecision.allowed).toBe(false);
      expect(restrictedDecision.blockedReferenceIds).toEqual([
        'ref_04_secret',
        'ref_summary_secret',
        'ref_old_link',
      ]);
      expect(restrictedDecision.leakedRestrictedTitles).toBe(false);
      const serialized = JSON.stringify(restrictedDecision);
      expect(serialized).not.toContain('TOPSECRET');

      // Mid-flight revoked reference blocks the whole request
      const midFlightRevoked = service.evaluateBotReferenceGuard(activeTrainer, [
        {
          referenceId: 'ref_public_01',
          kind: 'public_note',
          midFlightRevoked: true,
        },
      ]);
      expect(midFlightRevoked.allowed).toBe(false);
    });
  });

  describe('DrizzleAgentRepository PG 18 persistence contract', () => {
    it('writes bots (inheritsCreatorPrivileges=false) and immutable agent_revisions inside a Drizzle transaction', async () => {
      const insertedPayloads: unknown[] = [];
      const mockTx = {
        insert: vi.fn(() => ({
          values: vi.fn(async (payload: unknown) => {
            insertedPayloads.push(payload);
          }),
        })),
        update: vi.fn(() => ({
          set: vi.fn(() => ({
            where: vi.fn(async () => undefined),
          })),
        })),
      };

      const mockDb = {
        transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<void>) => {
          await fn(mockTx);
        }),
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(async () => []),
          })),
        })),
      } as unknown as AppDatabase;

      const repo = new DrizzleAgentRepository(mockDb);
      const service = new AgentLifecycleService(repo);
      const bot = await createBlankBot(service, {
        tenantId: TENANT_ID,
        projectId: PROJ_A,
        createdByActorId: ACTOR_A,
        displayName: '数据库持久化测试助手',
        responsibility: '验证持久化字段',
        outputFormat: '结构化结果',
      });

      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      expect(insertedPayloads).toHaveLength(2);
      expect(insertedPayloads[0]).toMatchObject({
        id: bot.bot.botId,
        tenantId: TENANT_ID,
        inheritsCreatorPrivileges: false,
      });
      expect(insertedPayloads[1]).toMatchObject({
        id: bot.activeRevision.revisionId,
        botId: bot.bot.botId,
        versionNumber: 1,
        immutable: true,
      });
    });
  });
});
