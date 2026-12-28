import { describe, expect, it } from 'vitest';
import {
  TemplatesCollabError,
  TemplatesCollabService,
  computeCanonicalSha256,
} from '@/domain/agents/templates-collab';

describe('Wave 3 Slot 2 · Templates & Collaboration Domain (US-050, US-089, US-112)', () => {
  // -------------------------------------------------------------------------
  // US-050: Versioned outcome designation (separate from follow-ups, zero source ledger mutation)
  // -------------------------------------------------------------------------
  describe('US-050 · Versioned Outcome Designation', () => {
    it('designates a general Bot result as an immutable versioned outcome without mutating the source ledger and keeps it separate from follow-ups', () => {
      const service = new TemplatesCollabService();
      const sourceLedger = Object.freeze({
        ledgerId: 'ledger_opp_001',
        quotedAmountCents: 18500000,
        status: 'pending_review',
        evidenceIds: ['ev_01', 'ev_02'],
      });
      const digestBefore = computeCanonicalSha256(sourceLedger);

      const v1 = service.designateBotResultAsOutcome({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        sourceBotId: 'bot_synth_minutes_a',
        sourceKind: 'conversation',
        sourceId: 'conv_synth_050',
        title: '客户报价评审定版成果',
        summary: '已完成三项核心商务条件核对并形成定版结论。',
        resultBody: '1. 含税报价 18.5 万元；2. 交付周期 15 个工作日；3. 质保 12 个月。',
        sourceLedgerSnapshot: sourceLedger,
        executionMode: 'byos_internal_self_use',
      });

      expect(v1.version).toBe(1);
      expect(v1.designationCategory).toBe('work_outcome');
      expect(v1.separateFromFollowUps).toBe(true);
      expect(v1.outcome.followUpDueAt).toBeNull();
      expect(v1.outcome.externalAutoSendBlocked).toBe(true);
      expect(v1.sourceLedgerImmutable).toBe(true);
      expect(v1.sourceLedgerDigestBefore).toBe(digestBefore);
      expect(v1.sourceLedgerDigestAfter).toBe(digestBefore);
      expect(computeCanonicalSha256(sourceLedger)).toBe(digestBefore);
      expect(v1.versions).toHaveLength(1);
      expect(v1.internalSelfUseNotice).toContain('内部自用模式');

      // Revise to v2 — v1 remains immutable in versions[]
      const v2 = service.reviseOutcomeDesignation({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        outcomeId: v1.outcome.outcomeId,
        expectedVersion: 1,
        summary: '补充财务复核口径说明后的定版结论。',
        changeNote: '补充含税口径说明',
        sourceLedgerSnapshot: sourceLedger,
      });

      expect(v2.version).toBe(2);
      expect(v2.versions).toHaveLength(2);
      expect(v2.versions[0]!.version).toBe(1);
      expect(v2.versions[0]!.summary).toBe('已完成三项核心商务条件核对并形成定版结论。');
      expect(v2.versions[1]!.version).toBe(2);
      expect(v2.versions[1]!.summary).toBe('补充财务复核口径说明后的定版结论。');

      // Linking a separate follow-up reference never alters outcome snapshots
      const v3 = service.linkFollowUpSeparately({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        outcomeId: v1.outcome.outcomeId,
        expectedVersion: 2,
        followUpId: 'fup_legal_sign_01',
      });
      expect(v3.version).toBe(3);
      expect(v3.linkedFollowUpIds).toEqual(['fup_legal_sign_01']);
      expect(v3.versions).toHaveLength(2);
      expect(v3.outcome.followUpDueAt).toBeNull();
    });

    it('rejects source ledger mutation attempts, follow-up conflation, and stale version revisions', () => {
      const service = new TemplatesCollabService();

      expect(() =>
        service.designateBotResultAsOutcome({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          sourceBotId: 'bot_synth_minutes_a',
          sourceKind: 'opportunity',
          sourceId: 'opp_alpha_001',
          title: '非法改写台账测试',
          summary: '尝试改写来源台账',
          resultBody: '正文',
          mutateSourceLedger: true,
        }),
      ).toThrowError(TemplatesCollabError);

      try {
        service.designateBotResultAsOutcome({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          sourceBotId: 'bot_synth_minutes_a',
          sourceKind: 'opportunity',
          sourceId: 'opp_alpha_001',
          title: '混写待跟进测试',
          summary: '尝试混入待跟进',
          resultBody: '正文',
          conflateAsFollowUp: true,
        });
        expect.fail('Expected FOLLOWUP_CONFLATION_FORBIDDEN');
      } catch (err) {
        expect(err).toBeInstanceOf(TemplatesCollabError);
        expect((err as TemplatesCollabError).code).toBe(
          'FOLLOWUP_CONFLATION_FORBIDDEN',
        );
      }

      const created = service.designateBotResultAsOutcome({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        sourceBotId: 'bot_synth_minutes_a',
        sourceKind: 'conversation',
        sourceId: 'conv_version_test',
        title: '版本并发测试',
        summary: '摘要',
        resultBody: '正文',
      });

      // Stale expectedVersion throws 412 VERSION_CONFLICT
      try {
        service.reviseOutcomeDesignation({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          outcomeId: created.outcome.outcomeId,
          expectedVersion: 99,
          changeNote: '过期版本提交',
        });
        expect.fail('Expected VERSION_CONFLICT');
      } catch (err) {
        expect(err).toBeInstanceOf(TemplatesCollabError);
        expect((err as TemplatesCollabError).code).toBe('VERSION_CONFLICT');
        expect((err as TemplatesCollabError).httpStatus).toBe(412);
      }
    });
  });

  // -------------------------------------------------------------------------
  // US-089: Scoped habit memory (authorized Bots only, zero cross-tenant/opp leak)
  // -------------------------------------------------------------------------
  describe('US-089 · Scoped Habit Memory', () => {
    it('grants habit memory ONLY to explicitly authorized Bots and never leaks across tenants, projects, or opportunities', () => {
      const service = new TemplatesCollabService();
      const directory = [
        {
          botId: 'bot_synth_opp03_a',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
        },
        {
          botId: 'bot_synth_minutes_a',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
        },
        {
          botId: 'bot_other_project_b',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_b',
        },
        {
          botId: 'bot_other_tenant',
          tenantId: 'tenant_other_999',
          projectId: 'proj_synth_pilot_a',
        },
      ];

      const oppHabit = service.createScopedHabitMemory({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        ownerActorId: 'approver_a',
        scopeKind: 'opportunity_only',
        scopeId: 'opp_alpha_001',
        title: '商机甲专属排版偏好',
        habitInstructions: '仅在商机甲输出时附带 13% 含税与未税双列金额对比。',
        authorizedBotIds: ['bot_synth_opp03_a'],
        botDirectory: directory,
      });

      expect(oppHabit.allowCrossTenantSharing).toBe(false);
      expect(oppHabit.allowCrossOpportunitySharing).toBe(false);

      // Authorized Bot + matching tenant/project/opportunity => visible
      expect(
        service.resolveHabitMemoriesForBot({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          botId: 'bot_synth_opp03_a',
          opportunityId: 'opp_alpha_001',
        }),
      ).toHaveLength(1);

      // Unauthorized Bot in SAME tenant/project/opportunity => ZERO leak
      expect(
        service.resolveHabitMemoriesForBot({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          botId: 'bot_synth_minutes_a',
          opportunityId: 'opp_alpha_001',
        }),
      ).toHaveLength(0);

      // Authorized Bot in DIFFERENT opportunity => ZERO leak
      expect(
        service.resolveHabitMemoriesForBot({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          botId: 'bot_synth_opp03_a',
          opportunityId: 'opp_beta_002',
        }),
      ).toHaveLength(0);

      // Missing opportunityId for opportunity_only memory => ZERO leak
      expect(
        service.resolveHabitMemoriesForBot({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          botId: 'bot_synth_opp03_a',
        }),
      ).toHaveLength(0);

      // Cross-tenant query => ZERO leak
      expect(
        service.resolveHabitMemoriesForBot({
          tenantId: 'tenant_other_999',
          projectId: 'proj_synth_pilot_a',
          botId: 'bot_synth_opp03_a',
          opportunityId: 'opp_alpha_001',
        }),
      ).toHaveLength(0);

      // Revoke authorized bot => immediately stops resolving
      const revoked = service.revokeHabitMemoryFromBot({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        memoryId: oppHabit.memoryId,
        botId: 'bot_synth_opp03_a',
        expectedVersion: 1,
      });
      expect(revoked.version).toBe(2);
      expect(revoked.status).toBe('archived');
      expect(
        service.resolveHabitMemoriesForBot({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          botId: 'bot_synth_opp03_a',
          opportunityId: 'opp_alpha_001',
        }),
      ).toHaveLength(0);
    });

    it('rejects wildcard bots, cross-project/cross-tenant bot grants, mismatched project scopeId, and secret leaks in habit text', () => {
      const service = new TemplatesCollabService();
      const directory = [
        {
          botId: 'bot_other_project_b',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_b',
        },
      ];

      // Wildcard bot rejected
      expect(() =>
        service.createScopedHabitMemory({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          ownerActorId: 'approver_a',
          scopeKind: 'project_only',
          scopeId: 'proj_synth_pilot_a',
          title: '通配符测试',
          habitInstructions: '测试',
          authorizedBotIds: ['*'],
        }),
      ).toThrowError(TemplatesCollabError);

      // Cross-project bot rejected via directory check
      expect(() =>
        service.createScopedHabitMemory({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          ownerActorId: 'approver_a',
          scopeKind: 'project_only',
          scopeId: 'proj_synth_pilot_a',
          title: '跨项目助手测试',
          habitInstructions: '测试',
          authorizedBotIds: ['bot_other_project_b'],
          botDirectory: directory,
        }),
      ).toThrowError(TemplatesCollabError);

      // Mismatched project_only scopeId rejected
      expect(() =>
        service.createScopedHabitMemory({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          ownerActorId: 'approver_a',
          scopeKind: 'project_only',
          scopeId: 'proj_synth_pilot_b',
          title: '越权范围测试',
          habitInstructions: '测试',
          authorizedBotIds: ['bot_synth_minutes_a'],
        }),
      ).toThrowError(TemplatesCollabError);

      // Secret inside habit instructions rejected
      const syntheticBearer = ['Bearer', 'demo_token_0000000000'].join(' ');
      expect(() =>
        service.createScopedHabitMemory({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          ownerActorId: 'approver_a',
          scopeKind: 'project_only',
          scopeId: 'proj_synth_pilot_a',
          title: '凭据拦截测试',
          habitInstructions: `调用接口时请附上 ${syntheticBearer}`,
          authorizedBotIds: ['bot_synth_minutes_a'],
        }),
      ).toThrowError(TemplatesCollabError);
    });
  });

  // -------------------------------------------------------------------------
  // US-112: Reusable Collaboration Workflow Template (Strips permissions/history/secrets)
  // -------------------------------------------------------------------------
  describe('US-112 · Reusable Collaboration Workflow Template', () => {
    it('strips 100% of permissions, conversation history, credentials, and inline secrets while enforcing manual-start only', () => {
      const service = new TemplatesCollabService();
      const syntheticApiKey = ['api_key', '000000000000'].join('=');
      const syntheticBearer = ['Bearer', '0000000000000000'].join(' ');
      const tpl = service.saveCollaborationTemplate({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        name: '周度核对与方案草拟顺序',
        description: `使用 ${syntheticApiKey} 的测试说明会自动脱敏`,
        steps: [
          {
            stepKey: 'check_evidence',
            title: '核对证据冲突',
            roleLabel: '商机查证助手',
            instructionTemplate:
              `不要带入 ${syntheticBearer}，仅按授权证据比对。`,
            expectedOutputFormat: '核查表',
            requiresHumanGate: true,
          },
          {
            stepKey: 'draft_summary',
            title: '形成对外单页草稿',
            roleLabel: '品牌内容助手',
            instructionTemplate: '汇总已签认摘要，严禁外发。',
            expectedOutputFormat: '一页纸草稿',
            requiresHumanGate: true,
          },
        ],
        sourceGrantIds: ['grt_secret_01', 'grt_secret_02'],
        sourceHistoryTurnIds: ['turn_01', 'turn_02', 'turn_03'],
        sourceCredentialRefs: ['cred_api_01'],
        sourceTranscriptExcerpt: '历史私密对话原文不应出现在模板中',
      });

      expect(tpl.autoStartAllowed).toBe(false);
      expect(tpl.requiresExplicitUserStart).toBe(true);
      expect(tpl.sanitizationReport.stripPermissions).toBe(true);
      expect(tpl.sanitizationReport.stripConversationHistory).toBe(true);
      expect(tpl.sanitizationReport.stripSecretsAndCredentials).toBe(true);
      expect(tpl.sanitizationReport.strippedPermissionsCount).toBe(2);
      expect(tpl.sanitizationReport.strippedHistoryCount).toBe(4);
      expect(tpl.sanitizationReport.strippedSecretsCount).toBeGreaterThanOrEqual(3);
      expect(tpl.sanitizationReport.retainedGrantIds).toEqual([]);
      expect(tpl.sanitizationReport.retainedHistoryTurnIds).toEqual([]);
      expect(tpl.sanitizationReport.retainedCredentialRefs).toEqual([]);

      const serialized = JSON.stringify(tpl);
      expect(serialized).not.toContain('grt_secret_01');
      expect(serialized).not.toContain('turn_01');
      expect(serialized).not.toContain('cred_api_01');
      expect(serialized).not.toContain('历史私密对话原文');
      expect(serialized).not.toContain(syntheticApiKey);
      expect(serialized).not.toContain(syntheticBearer);

      // Manual launch preparation has zero inherited grants/history/credentials
      const launchPlan = service.prepareManualLaunchFromTemplate({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        templateId: tpl.templateId,
        expectedVersion: 1,
      });
      expect(launchPlan.autoStarted).toBe(false);
      expect(launchPlan.requiresExplicitConfirm).toBe(true);
      expect(launchPlan.inheritedGrantIds).toEqual([]);
      expect(launchPlan.inheritedHistoryTurnIds).toEqual([]);
      expect(launchPlan.inheritedCredentialRefs).toEqual([]);
    });

    it('rejects attempts to retain permissions, history, secrets, or auto-start on save', () => {
      const service = new TemplatesCollabService();
      const base = {
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        name: '非法保留测试',
        description: '测试',
        steps: [
          {
            stepKey: 's1',
            title: '步骤一',
            roleLabel: '助手',
            instructionTemplate: '执行',
            expectedOutputFormat: '列表',
          },
        ],
      };

      expect(() =>
        service.saveCollaborationTemplate({ ...base, retainPermissions: true }),
      ).toThrowError(TemplatesCollabError);
      expect(() =>
        service.saveCollaborationTemplate({ ...base, retainHistory: true }),
      ).toThrowError(TemplatesCollabError);
      expect(() =>
        service.saveCollaborationTemplate({ ...base, retainSecrets: true }),
      ).toThrowError(TemplatesCollabError);
      expect(() =>
        service.saveCollaborationTemplate({ ...base, autoStartOnSave: true }),
      ).toThrowError(TemplatesCollabError);
    });
  });
});
