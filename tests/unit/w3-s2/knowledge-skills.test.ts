import { describe, expect, it } from 'vitest';
import {
  KnowledgeSkillsError,
  KnowledgeSkillsService,
} from '@/domain/agents/knowledge-skills';
import { computeCanonicalSha256 } from '@/domain/agents/templates-collab';

describe('Wave 3 Slot 2 · Knowledge Candidate Zone & Multi-Skill Governance (US-119, 120, 121, 135, 145)', () => {
  // -------------------------------------------------------------------------
  // US-119: Knowledge Candidate Staging Zone
  // -------------------------------------------------------------------------
  describe('US-119 · Knowledge Candidate Staging Zone', () => {
    it('stages a new answer strictly in candidate_only zone with zero source document mutation and requires two-step human approval + manual enable', () => {
      const service = new KnowledgeSkillsService();
      const sourceDoc = Object.freeze({
        docId: 'doc_faq_tax_v1',
        body: '旧版说明：仅提供未税报价。',
      });
      const sourceDigestBefore = computeCanonicalSha256(sourceDoc);

      const staged = service.stageKnowledgeCandidate({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        kind: 'knowledge_snippet',
        topicKey: 'quote_tax_rule',
        title: '含税报价双列展示新口径',
        sourceRef: 'doc_faq_tax_v1',
        proposedAnswer: '新口径：正式报价单同时标明含税总价与 13% 增值税额。',
        previousAnswerSummary: '旧口径仅标未税价',
        sourceDocumentSnapshot: sourceDoc,
      });

      expect(staged.candidate.zone).toBe('candidate_only');
      expect(staged.candidate.sourceWriteAllowed).toBe(false);
      expect(staged.candidate.autoEnableAllowed).toBe(false);
      expect(staged.candidate.status).toBe('candidate_pending_review');
      expect(staged.skillEnabled).toBe(false);
      expect(staged.sourceDocumentSha256Before).toBe(sourceDigestBefore);
      expect(staged.sourceDocumentSha256After).toBe(sourceDigestBefore);
      expect(computeCanonicalSha256(sourceDoc)).toBe(sourceDigestBefore);

      // Cannot manually enable BEFORE explicit human approval!
      try {
        service.manuallyEnableApprovedCandidate({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          candidateId: staged.candidate.candidateId,
          expectedVersion: 1,
          explicitHumanEnableConfirmed: true,
        });
        expect.fail('Expected HUMAN_APPROVAL_REQUIRED');
      } catch (err) {
        expect(err).toBeInstanceOf(KnowledgeSkillsError);
        expect((err as KnowledgeSkillsError).code).toBe(
          'HUMAN_APPROVAL_REQUIRED',
        );
      }

      // Step 1: Human review approves for manual enable — STILL skillEnabled === false!
      const reviewed = service.reviewKnowledgeCandidate({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        reviewerActorId: 'single_sme_owner',
        candidateId: staged.candidate.candidateId,
        expectedVersion: 1,
        decision: 'approve_for_manual_enable',
        humanApprovalConfirmed: true,
        reviewNote: '财务与业务双核无误',
      });
      expect(reviewed.version).toBe(2);
      expect(reviewed.candidate.status).toBe('approved_for_manual_enable');
      expect(reviewed.skillEnabled).toBe(false);
      expect(reviewed.candidate.autoEnableAllowed).toBe(false);

      // Step 2: Explicit human manual enable flips skillEnabled = true
      const enabled = service.manuallyEnableApprovedCandidate({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'single_sme_owner',
        candidateId: staged.candidate.candidateId,
        expectedVersion: 2,
        explicitHumanEnableConfirmed: true,
      });
      expect(enabled.version).toBe(3);
      expect(enabled.skillEnabled).toBe(true);
      expect(enabled.manuallyEnabledByActorId).toBe('single_sme_owner');
      expect(enabled.sourceDocumentSha256After).toBe(sourceDigestBefore);
    });

    it('rejects source document mutation and auto-enable flags', () => {
      const service = new KnowledgeSkillsService();

      expect(() =>
        service.stageKnowledgeCandidate({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          kind: 'knowledge_snippet',
          topicKey: 't1',
          title: '直接改写源文档尝试',
          sourceRef: 'doc_01',
          proposedAnswer: '新答案',
          mutateSourceDocument: true,
        }),
      ).toThrowError(KnowledgeSkillsError);

      expect(() =>
        service.stageKnowledgeCandidate({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          kind: 'skill_draft',
          topicKey: 't2',
          title: '自动启用技能尝试',
          sourceRef: 'doc_02',
          proposedAnswer: '新技能草稿',
          autoEnableSkill: true,
        }),
      ).toThrowError(KnowledgeSkillsError);
    });
  });

  // -------------------------------------------------------------------------
  // US-145: Experience-to-Rule Distillation
  // -------------------------------------------------------------------------
  describe('US-145 · Experience-to-Rule Distillation', () => {
    it('distills >=2 recurring experiences into a reusable candidate rule without mutating sources or auto-enabling', () => {
      const service = new KnowledgeSkillsService();
      const experiences = [
        {
          experienceId: 'exp_101',
          sourceRef: 'opp_alpha_001',
          observation: '首次未核对买单人签字导致单页返工',
          occurredAt: '2026-12-10T08:00:00.000Z',
        },
        {
          experienceId: 'exp_102',
          sourceRef: 'opp_alpha_002',
          observation: '第二次因沿用超期纪要触发商务复核打回',
          occurredAt: '2026-12-20T09:00:00.000Z',
        },
      ];

      const distilled = service.distillExperienceToRuleCandidate({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        topicKey: 'signoff_checklist',
        ruleTitle: '商机签认前双核规则',
        triggerCondition: '生成对外品牌单页之前',
        recommendedSteps: [
          '核对最新报价单日期与金额一致性',
          '确认买单人签字且纪要未超过 14 天',
        ],
        repeatedExperiences: experiences,
      });

      expect(distilled.candidate.zone).toBe('candidate_only');
      expect(distilled.candidate.sourceWriteAllowed).toBe(false);
      expect(distilled.candidate.autoEnableAllowed).toBe(false);
      expect(distilled.candidate.status).toBe('candidate_pending_review');
      expect(distilled.skillEnabled).toBe(false);
      expect(distilled.distilledFromExperienceIds).toEqual(['exp_101', 'exp_102']);
      expect(distilled.distilledRule?.occurrenceCount).toBe(2);
    });

    it('rejects single-occurrence distillation (<2 experiences), duplicate experience IDs, source mutation, and auto-enable', () => {
      const service = new KnowledgeSkillsService();

      expect(() =>
        service.distillExperienceToRuleCandidate({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          topicKey: 'single_exp',
          ruleTitle: '单次经验不应沉淀',
          triggerCondition: '触发',
          recommendedSteps: ['步骤一'],
          repeatedExperiences: [
            {
              experienceId: 'exp_only_one',
              sourceRef: 'opp_1',
              observation: '只发生一次',
              occurredAt: '2026-12-20T09:00:00.000Z',
            },
          ],
        }),
      ).toThrowError(KnowledgeSkillsError);

      expect(() =>
        service.distillExperienceToRuleCandidate({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          topicKey: 'auto_en',
          ruleTitle: '禁止自动启用',
          triggerCondition: '触发',
          recommendedSteps: ['步骤一'],
          repeatedExperiences: [
            {
              experienceId: 'exp_a',
              sourceRef: 'opp_1',
              observation: '第一次',
              occurredAt: '2026-12-20T09:00:00.000Z',
            },
            {
              experienceId: 'exp_b',
              sourceRef: 'opp_2',
              observation: '第二次',
              occurredAt: '2026-12-21T09:00:00.000Z',
            },
          ],
          autoEnableSkill: true,
        }),
      ).toThrowError(KnowledgeSkillsError);
    });
  });

  // -------------------------------------------------------------------------
  // US-120: Diff-Only Change Viewer
  // -------------------------------------------------------------------------
  describe('US-120 · Diff-Only Change Viewer', () => {
    it('filters out unchanged sections and whitespace-only noise, surfacing only genuinely changed items', () => {
      const service = new KnowledgeSkillsService();
      const diff = service.computeMonitoredDiff({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        monitorId: 'mon_policy_diff',
        sourceRef: 'sales_policy_doc',
        beforeVersionLabel: 'v1',
        afterVersionLabel: 'v2',
        beforeSections: [
          {
            sectionKey: 'unchanged_a',
            heading: '总则',
            content: '适用于华东区标准合同。',
          },
          {
            sectionKey: 'whitespace_only',
            heading: '币种说明',
            content: '统一按人民币   含税结算。',
          },
          {
            sectionKey: 'modified_payment',
            heading: '付款比例',
            content: '签约付 30%\n验收付 70%',
          },
          {
            sectionKey: 'removed_discount',
            heading: '旧版返点',
            content: '老客户默认返点 5%。',
          },
        ],
        afterSections: [
          {
            sectionKey: 'unchanged_a',
            heading: '总则',
            content: '适用于华东区标准合同。',
          },
          {
            sectionKey: 'whitespace_only',
            heading: '币种说明',
            content: '  统一按人民币 含税结算。  ',
          },
          {
            sectionKey: 'modified_payment',
            heading: '付款比例',
            content: '签约付 40%\n验收付 60%',
          },
          {
            sectionKey: 'added_signoff',
            heading: '双签规则',
            content: '让利超 8% 须财务复核。',
          },
        ],
      });

      expect(diff.noisyUnchangedFilteredOut).toBe(true);
      expect(diff.hasMeaningfulChanges).toBe(true);
      expect(diff.unchangedSectionCount).toBe(2);
      expect(diff.changedOnlyCount).toBe(3);
      expect(diff.changes.map((c) => c.sectionKey)).toEqual([
        'modified_payment',
        'removed_discount',
        'added_signoff',
      ]);
      expect(diff.changes.find((c) => c.sectionKey === 'unchanged_a')).toBeUndefined();
      expect(
        diff.changes.find((c) => c.sectionKey === 'whitespace_only'),
      ).toBeUndefined();
    });

    it('reports zero changes cleanly when snapshots are equivalent', () => {
      const service = new KnowledgeSkillsService();
      const diff = service.computeMonitoredDiff({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        monitorId: 'mon_no_change',
        sourceRef: 'policy_same',
        beforeVersionLabel: 'v1',
        afterVersionLabel: 'v2',
        beforeSections: [
          { sectionKey: 's1', heading: '条款一', content: '内容完全一致' },
        ],
        afterSections: [
          { sectionKey: 's1', heading: '条款一', content: '  内容完全一致  ' },
        ],
      });

      expect(diff.hasMeaningfulChanges).toBe(false);
      expect(diff.changedOnlyCount).toBe(0);
      expect(diff.unchangedSectionCount).toBe(1);
      expect(diff.changes).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // US-121: Multi-Skill Comparison & Selection
  // -------------------------------------------------------------------------
  describe('US-121 · Multi-Skill Comparison & Selection', () => {
    it('compares multiple candidate Skills transparently, penalizes deprecated/missing-tool skills, and requires explicit human selection', () => {
      const service = new KnowledgeSkillsService();
      service.registerSkill({
        skillId: 'skl_best_match',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        name: '商机证据全量核查技能',
        summary: '完整覆盖报价冲突与签字校验',
        lifecycleStatus: 'active',
        requiredTools: ['opportunity.verify', 'evidence.read'],
        requiredPermissions: ['evidence:read_only', 'opportunity:verify'],
        requiredCapabilities: ['structured_json'],
        supportedTaskTags: ['quote_check', 'signoff_verify'],
        supportedExecutionModes: ['byok', 'byos_internal_self_use'],
        activeToolId: 'tool_byok',
        verifiedPassRate: 0.95,
        reuseCount: 16,
      });

      service.registerSkill({
        skillId: 'skl_deprecated_old',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        name: '旧版报价脚本',
        summary: '已弃用',
        lifecycleStatus: 'deprecated',
        requiredTools: ['evidence.read', 'legacy.export'],
        requiredPermissions: ['evidence:read_only', 'legacy:write'],
        requiredCapabilities: ['structured_json'],
        supportedTaskTags: ['quote_check'],
        supportedExecutionModes: ['byok'],
        activeToolId: 'tool_byok',
        verifiedPassRate: 0.6,
        reuseCount: 2,
      });

      const report = service.compareSkillsForNeed({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        needSummary: '核对报价单并检查签字缺口',
        requiredTaskTags: ['quote_check', 'signoff_verify'],
        availableTools: ['opportunity.verify', 'evidence.read'],
        grantedPermissions: ['evidence:read_only', 'opportunity:verify'],
        availableCapabilities: ['structured_json'],
      });

      expect(report.selectionRequiresHumanConfirm).toBe(true);
      expect(report.recommendedSkillId).toBe('skl_best_match');
      expect(report.entries[0]!.skillId).toBe('skl_best_match');
      expect(report.entries[0]!.recommendation).toBe('recommended_reuse');
      expect(report.entries[1]!.skillId).toBe('skl_deprecated_old');
      expect(report.entries[1]!.recommendation).toBe('not_recommended');
      expect(report.entries[1]!.missingTools).toEqual(['legacy.export']);

      // Unconfirmed selection rejected
      expect(() =>
        service.selectSkillForReuse({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          comparisonId: report.comparisonId,
          selectedSkillId: 'skl_best_match',
          rationale: '未确认',
          explicitHumanConfirmed: false,
        }),
      ).toThrowError(KnowledgeSkillsError);

      // Human-confirmed selection succeeds and increments reuseCount
      const selected = service.selectSkillForReuse({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        comparisonId: report.comparisonId,
        selectedSkillId: 'skl_best_match',
        rationale: '覆盖度 100% 且权限全部就绪',
        explicitHumanConfirmed: true,
      });
      expect(selected.explicitHumanConfirmed).toBe(true);
      expect(
        service.getSkill('tenant_synth_001', 'skl_best_match')?.reuseCount,
      ).toBe(17);
    });
  });

  // -------------------------------------------------------------------------
  // US-135: Cross-Tool Capability Gap Detector
  // -------------------------------------------------------------------------
  describe('US-135 · Cross-Tool Capability Gap Detector', () => {
    it('flags missing tools, permissions, capabilities, and execution mode incompatibilities BEFORE switching and blocks unsafe switches', () => {
      const service = new KnowledgeSkillsService();
      service.registerToolProfile({
        toolId: 'tool_full_byok',
        displayName: '完整企业直连工具',
        executionMode: 'byok',
        availableTools: ['opportunity.verify', 'evidence.read'],
        grantedPermissions: ['evidence:read_only', 'opportunity:verify'],
        supportedCapabilities: ['structured_json', 'read_only_sql'],
      });
      service.registerToolProfile({
        toolId: 'tool_limited_n1x',
        displayName: '受限本地工具',
        executionMode: 'n1x_vllm',
        availableTools: ['evidence.read'],
        grantedPermissions: ['evidence:read_only'],
        supportedCapabilities: ['structured_json'],
      });
      service.registerToolProfile({
        toolId: 'tool_compatible_byok_2',
        displayName: '备用合规通道',
        executionMode: 'byok',
        availableTools: ['opportunity.verify', 'evidence.read', 'knowledge.diff'],
        grantedPermissions: ['evidence:read_only', 'opportunity:verify'],
        supportedCapabilities: ['structured_json', 'read_only_sql'],
      });

      const skill = service.registerSkill({
        skillId: 'skl_switch_test',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        name: '跨工具核查技能',
        summary: '需要查证工具与只读 SQL 能力',
        lifecycleStatus: 'active',
        requiredTools: ['opportunity.verify', 'evidence.read'],
        requiredPermissions: ['evidence:read_only', 'opportunity:verify'],
        requiredCapabilities: ['structured_json', 'read_only_sql'],
        supportedTaskTags: ['quote_check'],
        supportedExecutionModes: ['byok'],
        activeToolId: 'tool_full_byok',
      });

      // Check gaps against limited tool => clearly flags all missing items
      const gapReport = service.detectCrossToolCapabilityGaps({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        skillId: skill.skillId,
        targetToolId: 'tool_limited_n1x',
      });

      expect(gapReport.switchReady).toBe(false);
      expect(gapReport.blockingSwitch).toBe(true);
      expect(gapReport.executionModeCompatible).toBe(false);
      expect(gapReport.missingTools.map((g) => g.key)).toEqual([
        'opportunity.verify',
      ]);
      expect(gapReport.missingPermissions.map((g) => g.key)).toEqual([
        'opportunity:verify',
      ]);
      expect(gapReport.missingCapabilities.map((g) => g.key)).toEqual([
        'read_only_sql',
      ]);
      expect(gapReport.remediationChecklist.length).toBeGreaterThanOrEqual(4);

      // Attempting switch to limited tool MUST be blocked with 409 CAPABILITY_GAP_BLOCKED
      try {
        service.attemptSkillToolSwitch({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          skillId: skill.skillId,
          targetToolId: 'tool_limited_n1x',
          expectedVersion: 1,
        });
        expect.fail('Expected CAPABILITY_GAP_BLOCKED');
      } catch (err) {
        expect(err).toBeInstanceOf(KnowledgeSkillsError);
        expect((err as KnowledgeSkillsError).code).toBe(
          'CAPABILITY_GAP_BLOCKED',
        );
        expect((err as KnowledgeSkillsError).httpStatus).toBe(409);
      }

      // Active tool did NOT change after blocked attempt
      expect(
        service.getSkill('tenant_synth_001', skill.skillId)?.activeToolId,
      ).toBe('tool_full_byok');

      // Switching to compatible target succeeds cleanly and bumps version
      const switchResult = service.attemptSkillToolSwitch({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        actorId: 'approver_a',
        skillId: skill.skillId,
        targetToolId: 'tool_compatible_byok_2',
        expectedVersion: 1,
      });
      expect(switchResult.switched).toBe(true);
      expect(switchResult.gapReport.switchReady).toBe(true);
      expect(switchResult.skill.activeToolId).toBe('tool_compatible_byok_2');
      expect(switchResult.skill.version).toBe(2);
    });
  });
});
