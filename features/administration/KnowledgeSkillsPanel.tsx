'use client';

import { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  BookMarked,
  CheckCircle2,
  FileDiff,
  GitBranch,
  Layers,
  Lock,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { z } from 'zod';
import {
  type ExecutionMode,
} from '@contracts/identity';
import {
  KnowledgeSkillsError,
  KnowledgeSkillsService,
  getKnowledgeSkillsService,
  type CrossToolCapabilityGapReport,
  type KnowledgeCandidateAggregate,
  type MonitoredChangeDiff,
  type MultiSkillComparisonReport,
  type SkillDefinitionRecord,
  type ToolRuntimeProfile,
} from '@/domain/agents/knowledge-skills';
import {
  TemplatesCollabError,
  TemplatesCollabService,
  getTemplatesCollabService,
  type CollaborationWorkflowTemplate,
  type DesignatedOutcomeAggregate,
  type HabitMemoryScopeKind,
  type ManualLaunchPlanFromTemplate,
  type ScopedHabitMemoryRecord,
} from '@/domain/agents/templates-collab';
import { opcorbitFetch } from '@/client-runtime';
import { Badge, Button, Card, InternalSelfUseBanner } from '@/ui/harness';
import styles from './administration.module.css';

export interface KnowledgeSkillsInitialData {
  tenantId: string;
  projectId: string;
  actorId: string;
  executionMode?: ExecutionMode;
  policyEpoch?: number;
  outcomes?: DesignatedOutcomeAggregate[];
  habitMemories?: ScopedHabitMemoryRecord[];
  collabTemplates?: CollaborationWorkflowTemplate[];
  candidates?: KnowledgeCandidateAggregate[];
  diffs?: MonitoredChangeDiff[];
  skills?: SkillDefinitionRecord[];
  toolProfiles?: ToolRuntimeProfile[];
}

export interface KnowledgeSkillsPanelProps {
  initialTab?: PanelTab;
  initialData?: KnowledgeSkillsInitialData;
  hasLiveSession?: boolean;
}

type PanelTab =
  | 'outcomes-templates'
  | 'knowledge-candidates'
  | 'monitored-diffs'
  | 'skills-governance';

const LooseEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.record(z.string(), z.unknown()),
});

function createClientIdempotencyKey(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return '尚未记录';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toISOString().slice(0, 16).replace('T', ' ');
}

const SCOPE_LABELS: Record<HabitMemoryScopeKind, string> = {
  conversation_only: '仅当前会话',
  project_only: '仅当前项目',
  opportunity_only: '仅当前商机',
};

const CANDIDATE_STATUS_LABELS: Record<
  KnowledgeCandidateAggregate['candidate']['status'],
  string
> = {
  candidate_pending_review: '待人工审核',
  approved_for_manual_enable: '已审待手动启用',
  rejected: '已驳回',
  archived: '已归档',
};

const CANDIDATE_KIND_LABELS: Record<
  KnowledgeCandidateAggregate['candidate']['kind'],
  string
> = {
  knowledge_snippet: '知识新答案',
  skill_draft: '技能草稿',
  workflow_pattern: '经验复用规则',
};

const SKILL_STATUS_LABELS: Record<
  SkillDefinitionRecord['lifecycleStatus'],
  string
> = {
  draft: '草稿待验证',
  active: '已启用',
  deprecated: '已弃用',
};

const RECOMMENDATION_LABELS: Record<
  MultiSkillComparisonReport['entries'][number]['recommendation'],
  string
> = {
  recommended_reuse: '建议优先复用',
  reusable_with_gaps: '补齐缺口后可用',
  not_recommended: '暂不建议复用',
};

export function KnowledgeSkillsPanel({
  initialTab = 'knowledge-candidates',
  initialData,
  hasLiveSession = false,
}: KnowledgeSkillsPanelProps) {
  const tenantId = initialData?.tenantId ?? 'tenant_synth_001';
  const projectId = initialData?.projectId ?? 'proj_synth_pilot_a';
  const actorId = initialData?.actorId ?? 'approver_a';
  const executionMode: ExecutionMode =
    initialData?.executionMode ?? 'byos_internal_self_use';
  const policyEpoch = initialData?.policyEpoch ?? 1;

  const templatesServiceRef = useRef<TemplatesCollabService | null>(null);
  if (!templatesServiceRef.current) {
    templatesServiceRef.current = getTemplatesCollabService();
  }
  const knowledgeServiceRef = useRef<KnowledgeSkillsService | null>(null);
  if (!knowledgeServiceRef.current) {
    knowledgeServiceRef.current = getKnowledgeSkillsService();
  }

  const [activeTab, setActiveTab] = useState<PanelTab>(initialTab);
  const [notice, setNotice] = useState<{
    tone: 'good' | 'warn';
    message: string;
  } | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  // Domain states
  const [outcomes, setOutcomes] = useState<DesignatedOutcomeAggregate[]>(
    () =>
      initialData?.outcomes ??
      templatesServiceRef.current!.listOutcomes(tenantId, [projectId]),
  );
  const [habitMemories, setHabitMemories] = useState<ScopedHabitMemoryRecord[]>(
    () =>
      initialData?.habitMemories ??
      templatesServiceRef.current!.listHabitMemories(tenantId, [projectId]),
  );
  const [collabTemplates, setCollabTemplates] = useState<
    CollaborationWorkflowTemplate[]
  >(
    () =>
      initialData?.collabTemplates ??
      templatesServiceRef.current!.listCollaborationTemplates(tenantId, [
        projectId,
      ]),
  );
  const [manualLaunchPlan, setManualLaunchPlan] =
    useState<ManualLaunchPlanFromTemplate | null>(null);

  const [candidates, setCandidates] = useState<KnowledgeCandidateAggregate[]>(
    () =>
      initialData?.candidates ??
      knowledgeServiceRef.current!.listCandidates(tenantId, [projectId]),
  );
  const [diffs, setDiffs] = useState<MonitoredChangeDiff[]>(
    () =>
      initialData?.diffs ??
      knowledgeServiceRef.current!.listMonitoredDiffs(tenantId, [projectId]),
  );
  const [skills, setSkills] = useState<SkillDefinitionRecord[]>(
    () =>
      initialData?.skills ??
      knowledgeServiceRef.current!.listSkills(tenantId, [projectId]),
  );
  const toolProfiles = useMemo<ToolRuntimeProfile[]>(
    () =>
      initialData?.toolProfiles ??
      knowledgeServiceRef.current!.listToolProfiles(),
    [initialData?.toolProfiles],
  );

  // Form states: Outcome designation
  const [outcomeTitle, setOutcomeTitle] = useState('');
  const [outcomeSummary, setOutcomeSummary] = useState('');
  const [outcomeBody, setOutcomeBody] = useState('');

  // Form states: Scoped habit memory
  const [habitTitle, setHabitTitle] = useState('');
  const [habitInstructions, setHabitInstructions] = useState('');
  const [habitScopeKind, setHabitScopeKind] =
    useState<HabitMemoryScopeKind>('project_only');
  const [habitScopeId, setHabitScopeId] = useState(projectId);
  const [habitBotId, setHabitBotId] = useState('bot_synth_minutes_a');

  // Form states: Collaboration workflow template
  const [tplName, setTplName] = useState('');
  const [tplDescription, setTplDescription] = useState('');
  const [tplFirstStepTitle, setTplFirstStepTitle] = useState('核对证据与报价');
  const [tplSecondStepTitle, setTplSecondStepTitle] = useState('生成内部交付草稿');

  // Form states: Knowledge candidate staging
  const [candTopicKey, setCandTopicKey] = useState('delivery_terms');
  const [candTitle, setCandTitle] = useState('');
  const [candSourceRef, setCandSourceRef] = useState('doc_sales_handbook_v1');
  const [candAnswer, setCandAnswer] = useState('');

  // Form states: Diff viewer
  const [diffBeforeText, setDiffBeforeText] = useState(
    '标准交付期为 15 个工作日，质保期 12 个月。',
  );
  const [diffAfterText, setDiffAfterText] = useState(
    '标准交付期调整为 12 个工作日，质保期延长至 18 个月。',
  );

  // Form states: Multi-skill comparison & Cross-tool capability gap
  const [needSummary, setNeedSummary] = useState(
    '核对项目报价单版本冲突并校验买单人签字缺口',
  );
  const [needTagsInput, setNeedTagsInput] = useState(
    'quote_check, conflict_audit, signoff_verify',
  );
  const [comparisonReport, setComparisonReport] =
    useState<MultiSkillComparisonReport | null>(null);
  const [selectedGapSkillId, setSelectedGapSkillId] = useState<string>(
    skills[0]?.skillId ?? 'skl_synth_quote_verify',
  );
  const [selectedTargetToolId, setSelectedTargetToolId] = useState<string>(
    toolProfiles[2]?.toolId ?? 'tool_private_n1x',
  );
  const [gapReport, setGapReport] =
    useState<CrossToolCapabilityGapReport | null>(null);

  const stats = useMemo(
    () => ({
      pendingCandidates: candidates.filter(
        (c) => c.candidate.status === 'candidate_pending_review',
      ).length,
      activeSkills: skills.filter((s) => s.lifecycleStatus === 'active').length,
      outcomesCount: outcomes.length,
      templatesCount: collabTemplates.length,
    }),
    [candidates, skills, outcomes, collabTemplates],
  );

  function showSuccess(message: string) {
    setErrorText(null);
    setNotice({ tone: 'good', message });
  }

  function showError(err: unknown) {
    const msg =
      err instanceof KnowledgeSkillsError || err instanceof TemplatesCollabError
        ? err.message
        : err instanceof Error
          ? err.message
          : '操作未完成，请核对输入后重试。';
    setErrorText(msg);
  }

  // --- Handlers: Outcomes, Habit Memory, Collaboration Templates ---

  async function handleDesignateOutcome() {
    try {
      const payload = {
        action: 'designate_outcome' as const,
        projectId,
        sourceBotId: 'bot_synth_minutes_a',
        sourceKind: 'conversation' as const,
        sourceId: `conv_${Date.now().toString(36)}`,
        title: outcomeTitle.trim(),
        summary: outcomeSummary.trim(),
        resultBody: outcomeBody.trim(),
        status: 'completed' as const,
        executionMode,
      };

      if (hasLiveSession) {
        const res = await opcorbitFetch(
          '/api/v1/knowledge/templates',
          LooseEnvelopeSchema,
          {
            method: 'POST',
            idempotencyKey: createClientIdempotencyKey('idem_out'),
            ifMatchVersion: policyEpoch,
            body: payload,
          },
        );
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        const created = res.data.data.outcome as DesignatedOutcomeAggregate;
        setOutcomes((prev) => [created, ...prev]);
      } else {
        const created = templatesServiceRef.current!.designateBotResultAsOutcome({
          tenantId,
          projectId,
          actorId,
          sourceBotId: payload.sourceBotId,
          sourceKind: payload.sourceKind,
          sourceId: payload.sourceId,
          title: payload.title,
          summary: payload.summary,
          resultBody: payload.resultBody,
          status: payload.status,
          executionMode,
        });
        setOutcomes((prev) => [created, ...prev]);
      }

      setOutcomeTitle('');
      setOutcomeSummary('');
      setOutcomeBody('');
      showSuccess('已将结果定版为独立工作成果，原始台账与待跟进清单保持不变。');
    } catch (err) {
      showError(err);
    }
  }

  async function handleCreateHabitMemory() {
    try {
      const effectiveScopeId =
        habitScopeKind === 'project_only' ? projectId : habitScopeId.trim();
      const payload = {
        action: 'create_habit_memory' as const,
        projectId,
        scopeKind: habitScopeKind,
        scopeId: effectiveScopeId,
        title: habitTitle.trim(),
        habitInstructions: habitInstructions.trim(),
        authorizedBotIds: [habitBotId.trim()],
        executionMode,
      };

      if (hasLiveSession) {
        const res = await opcorbitFetch(
          '/api/v1/knowledge/templates',
          LooseEnvelopeSchema,
          {
            method: 'POST',
            idempotencyKey: createClientIdempotencyKey('idem_hab'),
            ifMatchVersion: policyEpoch,
            body: payload,
          },
        );
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        const created = res.data.data.habitMemory as ScopedHabitMemoryRecord;
        setHabitMemories((prev) => [created, ...prev]);
      } else {
        const created = templatesServiceRef.current!.createScopedHabitMemory({
          tenantId,
          projectId,
          ownerActorId: actorId,
          scopeKind: payload.scopeKind,
          scopeId: payload.scopeId,
          title: payload.title,
          habitInstructions: payload.habitInstructions,
          authorizedBotIds: payload.authorizedBotIds,
          executionMode,
        });
        setHabitMemories((prev) => [created, ...prev]);
      }

      setHabitTitle('');
      setHabitInstructions('');
      showSuccess('已保存受控工作习惯，仅授权指定助手在限定范围内读取。');
    } catch (err) {
      showError(err);
    }
  }

  async function handleSaveCollabTemplate() {
    try {
      const payload = {
        action: 'save_collab_template' as const,
        projectId,
        name: tplName.trim(),
        description: tplDescription.trim(),
        steps: [
          {
            stepKey: 'step_one',
            title: tplFirstStepTitle.trim() || '第一步',
            roleLabel: '查证助手',
            instructionTemplate: '仅基于授权资料核对关键条款并标注缺口。',
            expectedOutputFormat: '核对摘要与待补清单',
            requiresHumanGate: true,
          },
          {
            stepKey: 'step_two',
            title: tplSecondStepTitle.trim() || '第二步',
            roleLabel: '交付草拟助手',
            instructionTemplate: '汇总已确认内容形成内部交付草稿，不外发。',
            expectedOutputFormat: '结构化一页纸草稿',
            requiresHumanGate: true,
          },
        ],
        sourceGrantIds: ['grt_runtime_ephemeral'],
        sourceHistoryTurnIds: ['turn_runtime_ephemeral'],
        sourceCredentialRefs: ['cred_runtime_ephemeral'],
        executionMode,
      };

      if (hasLiveSession) {
        const res = await opcorbitFetch(
          '/api/v1/knowledge/templates',
          LooseEnvelopeSchema,
          {
            method: 'POST',
            idempotencyKey: createClientIdempotencyKey('idem_ctpl'),
            ifMatchVersion: policyEpoch,
            body: payload,
          },
        );
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        const created = res.data.data
          .collabTemplate as CollaborationWorkflowTemplate;
        setCollabTemplates((prev) => [created, ...prev]);
      } else {
        const created = templatesServiceRef.current!.saveCollaborationTemplate({
          tenantId,
          projectId,
          actorId,
          name: payload.name,
          description: payload.description,
          steps: payload.steps,
          sourceGrantIds: payload.sourceGrantIds,
          sourceHistoryTurnIds: payload.sourceHistoryTurnIds,
          sourceCredentialRefs: payload.sourceCredentialRefs,
          executionMode,
        });
        setCollabTemplates((prev) => [created, ...prev]);
      }

      setTplName('');
      setTplDescription('');
      showSuccess('已保存协作顺序模板，运行时权限、对话历史与凭据已自动剥离。');
    } catch (err) {
      showError(err);
    }
  }

  async function handlePrepareManualLaunch(tpl: CollaborationWorkflowTemplate) {
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/knowledge/templates/${tpl.templateId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            idempotencyKey: createClientIdempotencyKey('idem_launch'),
            ifMatchVersion: tpl.version,
            body: { action: 'prepare_manual_launch', executionMode },
          },
        );
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        setManualLaunchPlan(
          res.data.data.launchPlan as ManualLaunchPlanFromTemplate,
        );
      } else {
        const plan = templatesServiceRef.current!.prepareManualLaunchFromTemplate({
          tenantId,
          projectId,
          actorId,
          templateId: tpl.templateId,
          expectedVersion: tpl.version,
          executionMode,
        });
        setManualLaunchPlan(plan);
      }
      showSuccess(`已为模板「${tpl.name}」生成手动启动清单，需本人再次确认后运行。`);
    } catch (err) {
      showError(err);
    }
  }

  // --- Handlers: Knowledge Candidates & Review ---

  async function handleStageCandidate() {
    try {
      const payload = {
        action: 'stage_candidate' as const,
        projectId,
        kind: 'knowledge_snippet' as const,
        topicKey: candTopicKey.trim(),
        title: candTitle.trim(),
        sourceRef: candSourceRef.trim(),
        proposedAnswer: candAnswer.trim(),
        executionMode,
      };

      if (hasLiveSession) {
        const res = await opcorbitFetch(
          '/api/v1/knowledge/candidates',
          LooseEnvelopeSchema,
          {
            method: 'POST',
            idempotencyKey: createClientIdempotencyKey('idem_cand'),
            ifMatchVersion: policyEpoch,
            body: payload,
          },
        );
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        const created = res.data.data.candidate as KnowledgeCandidateAggregate;
        setCandidates((prev) => [created, ...prev]);
      } else {
        const created = knowledgeServiceRef.current!.stageKnowledgeCandidate({
          tenantId,
          projectId,
          actorId,
          kind: payload.kind,
          topicKey: payload.topicKey,
          title: payload.title,
          sourceRef: payload.sourceRef,
          proposedAnswer: payload.proposedAnswer,
          executionMode,
        });
        setCandidates((prev) => [created, ...prev]);
      }

      setCandTitle('');
      setCandAnswer('');
      showSuccess('新答案已存入知识候选区，原始文档未被改动，也不会自动启用。');
    } catch (err) {
      showError(err);
    }
  }

  async function handleReviewCandidate(
    item: KnowledgeCandidateAggregate,
    decision: 'approve_for_manual_enable' | 'reject',
  ) {
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/knowledge/candidates/${item.candidate.candidateId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            idempotencyKey: createClientIdempotencyKey('idem_rev'),
            ifMatchVersion: item.version,
            body: {
              action: 'review',
              decision,
              humanApprovalConfirmed: true,
              reviewNote:
                decision === 'approve_for_manual_enable'
                  ? '经人工复核内容准确，允许后续手动启用'
                  : '与当前口径不符，退回候选区',
            },
          },
        );
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        const updated = res.data.data.candidate as KnowledgeCandidateAggregate;
        setCandidates((prev) =>
          prev.map((c) =>
            c.candidate.candidateId === updated.candidate.candidateId
              ? updated
              : c,
          ),
        );
      } else {
        const updated = knowledgeServiceRef.current!.reviewKnowledgeCandidate({
          tenantId,
          projectId,
          reviewerActorId: actorId,
          candidateId: item.candidate.candidateId,
          expectedVersion: item.version,
          decision,
          humanApprovalConfirmed: true,
          reviewNote:
            decision === 'approve_for_manual_enable'
              ? '经人工复核内容准确，允许后续手动启用'
              : '与当前口径不符，退回候选区',
        });
        setCandidates((prev) =>
          prev.map((c) =>
            c.candidate.candidateId === updated.candidate.candidateId
              ? updated
              : c,
          ),
        );
      }
      showSuccess(
        decision === 'approve_for_manual_enable'
          ? '审核已通过，条目进入「待手动启用」状态，仍需单独确认启用。'
          : '已驳回该候选条目，原始文档保持未改动。',
      );
    } catch (err) {
      showError(err);
    }
  }

  async function handleManualEnableCandidate(item: KnowledgeCandidateAggregate) {
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/knowledge/candidates/${item.candidate.candidateId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            idempotencyKey: createClientIdempotencyKey('idem_enable'),
            ifMatchVersion: item.version,
            body: {
              action: 'manual_enable',
              explicitHumanEnableConfirmed: true,
            },
          },
        );
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        const updated = res.data.data.candidate as KnowledgeCandidateAggregate;
        setCandidates((prev) =>
          prev.map((c) =>
            c.candidate.candidateId === updated.candidate.candidateId
              ? updated
              : c,
          ),
        );
      } else {
        const updated =
          knowledgeServiceRef.current!.manuallyEnableApprovedCandidate({
            tenantId,
            projectId,
            actorId,
            candidateId: item.candidate.candidateId,
            expectedVersion: item.version,
            explicitHumanEnableConfirmed: true,
          });
        setCandidates((prev) =>
          prev.map((c) =>
            c.candidate.candidateId === updated.candidate.candidateId
              ? updated
              : c,
          ),
        );
      }
      showSuccess(`已由负责人手动启用「${item.candidate.title}」。`);
    } catch (err) {
      showError(err);
    }
  }

  // --- Handlers: Monitored Diffs ---

  async function handleComputeDiff() {
    try {
      const payload = {
        projectId,
        monitorId: `mon_manual_${Date.now().toString(36)}`,
        sourceRef: 'policy_terms_monitor',
        beforeVersionLabel: '上一监测快照',
        afterVersionLabel: '本次监测快照',
        beforeSections: [
          {
            sectionKey: 'unchanged_scope',
            heading: '适用对象',
            content: '国内工业设备与商贸团队标准报价流程。',
          },
          {
            sectionKey: 'delivery_clause',
            heading: '交付与质保条款',
            content: diffBeforeText,
          },
        ],
        afterSections: [
          {
            sectionKey: 'unchanged_scope',
            heading: '适用对象',
            content: '国内工业设备与商贸团队标准报价流程。',
          },
          {
            sectionKey: 'delivery_clause',
            heading: '交付与质保条款',
            content: diffAfterText,
          },
        ],
      };

      if (hasLiveSession) {
        const res = await opcorbitFetch(
          '/api/v1/knowledge/diffs',
          LooseEnvelopeSchema,
          {
            method: 'POST',
            idempotencyKey: createClientIdempotencyKey('idem_diff'),
            ifMatchVersion: policyEpoch,
            body: payload,
          },
        );
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        const created = res.data.data.diff as MonitoredChangeDiff;
        setDiffs((prev) => [created, ...prev]);
      } else {
        const created = knowledgeServiceRef.current!.computeMonitoredDiff({
          tenantId,
          actorId,
          ...payload,
        });
        setDiffs((prev) => [created, ...prev]);
      }
      showSuccess('已生成差异对比，仅展示实质变化的条款，未变化内容已自动折叠。');
    } catch (err) {
      showError(err);
    }
  }

  // --- Handlers: Multi-Skill Comparison & Cross-Tool Capability Gap ---

  async function handleCompareSkills() {
    try {
      const tags = needTagsInput
        .split(/[,，\s]+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      const payload = {
        action: 'compare_skills' as const,
        projectId,
        needSummary: needSummary.trim(),
        requiredTaskTags: tags,
        availableTools: ['opportunity.verify', 'evidence.read', 'knowledge.diff'],
        grantedPermissions: ['evidence:read_only', 'opportunity:verify'],
        availableCapabilities: ['structured_json', 'read_only_sql'],
      };

      if (hasLiveSession) {
        const res = await opcorbitFetch('/api/v1/skills', LooseEnvelopeSchema, {
          method: 'POST',
          idempotencyKey: createClientIdempotencyKey('idem_cmp'),
          ifMatchVersion: policyEpoch,
          body: payload,
        });
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        setComparisonReport(
          res.data.data.comparison as MultiSkillComparisonReport,
        );
      } else {
        const report = knowledgeServiceRef.current!.compareSkillsForNeed({
          tenantId,
          projectId,
          actorId,
          needSummary: payload.needSummary,
          requiredTaskTags: payload.requiredTaskTags,
          availableTools: payload.availableTools,
          grantedPermissions: payload.grantedPermissions,
          availableCapabilities: payload.availableCapabilities,
        });
        setComparisonReport(report);
      }
      showSuccess('已完成多技能综合比选，请人工确认最终复用方案。');
    } catch (err) {
      showError(err);
    }
  }

  async function handleCheckCapabilityGaps() {
    try {
      const payload = {
        action: 'check_capability_gaps' as const,
        projectId,
        skillId: selectedGapSkillId,
        targetToolId: selectedTargetToolId,
      };

      if (hasLiveSession) {
        const res = await opcorbitFetch('/api/v1/skills', LooseEnvelopeSchema, {
          method: 'POST',
          idempotencyKey: createClientIdempotencyKey('idem_gap'),
          ifMatchVersion: policyEpoch,
          body: payload,
        });
        if (!res.ok) {
          setErrorText(res.error.message);
          return;
        }
        const report = res.data.data.gapReport as CrossToolCapabilityGapReport;
        setGapReport(report);
        showSuccess(report.summaryText);
      } else {
        const report =
          knowledgeServiceRef.current!.detectCrossToolCapabilityGaps({
            tenantId,
            projectId,
            actorId,
            skillId: payload.skillId,
            targetToolId: payload.targetToolId,
          });
        setGapReport(report);
        showSuccess(report.summaryText);
      }
    } catch (err) {
      showError(err);
    }
  }

  return (
    <div className={styles.root}>
      {executionMode === 'byos_internal_self_use' && (
        <InternalSelfUseBanner executionMode={executionMode} />
      )}

      {/* KPI Overview */}
      <div className={styles.kpiGrid}>
        <div className={styles.kpiCard}>
          <span className={styles.kpiValue}>{stats.pendingCandidates}</span>
          <span className={styles.kpiLabel}>待审核知识候选</span>
        </div>
        <div className={styles.kpiCard}>
          <span className={styles.kpiValue}>{stats.activeSkills}</span>
          <span className={styles.kpiLabel}>已启用技能数</span>
        </div>
        <div className={styles.kpiCard}>
          <span className={styles.kpiValue}>{stats.outcomesCount}</span>
          <span className={styles.kpiLabel}>版本化工作成果</span>
        </div>
        <div className={styles.kpiCard}>
          <span className={styles.kpiValue}>{stats.templatesCount}</span>
          <span className={styles.kpiLabel}>可复用协作模板</span>
        </div>
      </div>

      {/* Feedback & Error Notices */}
      {notice && (
        <div
          role="status"
          style={{
            border: '1px solid var(--goodLine)',
            background: 'var(--goodBg)',
            color: 'var(--good)',
            borderRadius: 10,
            padding: '10px 14px',
            fontSize: 13,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <CheckCircle2 size={16} />
          <span>{notice.message}</span>
        </div>
      )}

      {errorText && (
        <div
          role="alert"
          style={{
            border: '1px solid var(--badLine)',
            background: 'var(--badBg)',
            color: 'var(--bad)',
            borderRadius: 10,
            padding: '10px 14px',
            fontSize: 13,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <AlertTriangle size={16} />
          <span>{errorText}</span>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className={styles.tabBar} role="tablist" aria-label="知识、技能与协作模板治理">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'knowledge-candidates'}
          className={`${styles.tabButton}${activeTab === 'knowledge-candidates' ? ` ${styles.tabButtonActive}` : ''}`}
          onClick={() => setActiveTab('knowledge-candidates')}
        >
          <BookMarked size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
          知识候选与经验规则
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'monitored-diffs'}
          className={`${styles.tabButton}${activeTab === 'monitored-diffs' ? ` ${styles.tabButtonActive}` : ''}`}
          onClick={() => setActiveTab('monitored-diffs')}
        >
          <FileDiff size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
          监测变化对比
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'skills-governance'}
          className={`${styles.tabButton}${activeTab === 'skills-governance' ? ` ${styles.tabButtonActive}` : ''}`}
          onClick={() => setActiveTab('skills-governance')}
        >
          <Wrench size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
          多技能比选与工具体检
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'outcomes-templates'}
          className={`${styles.tabButton}${activeTab === 'outcomes-templates' ? ` ${styles.tabButtonActive}` : ''}`}
          onClick={() => setActiveTab('outcomes-templates')}
        >
          <Layers size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
          成果定版、习惯与协作顺序
        </button>
      </div>

      {/* Tab 1: Knowledge Candidate Staging & Experience-to-Rule Distillation */}
      {activeTab === 'knowledge-candidates' && (
        <div className={styles.detailStack}>
          <Card
            title="知识候选区安全护栏"
            subtitle="仅候选暂存 · 不改原文档 · 不自动启用"
          >
            <p style={{ margin: 0, fontSize: 13, color: 'var(--sub)', lineHeight: 1.6 }}>
              同一问题的新答案与反复出现的经验规则都会先进入隔离候选区。系统严禁改写原始知识文档，也严禁跳过人工审核自动启用任何技能。
            </p>
          </Card>

          <Card title="暂存新答案到知识候选区" subtitle="原始文档只读保留">
            <div className={styles.formGrid}>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="cand-title">
                  候选标题
                </label>
                <input
                  id="cand-title"
                  className={styles.input}
                  value={candTitle}
                  onChange={(e) => setCandTitle(e.target.value)}
                  placeholder="例如：华东区标准设备质保口径更新说明"
                />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="cand-topic">
                    归属问题标识
                  </label>
                  <input
                    id="cand-topic"
                    className={styles.input}
                    value={candTopicKey}
                    onChange={(e) => setCandTopicKey(e.target.value)}
                  />
                </div>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="cand-source">
                    参考原始文档
                  </label>
                  <input
                    id="cand-source"
                    className={styles.input}
                    value={candSourceRef}
                    onChange={(e) => setCandSourceRef(e.target.value)}
                  />
                </div>
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="cand-answer">
                  新答案内容
                </label>
                <textarea
                  id="cand-answer"
                  className={styles.textarea}
                  value={candAnswer}
                  onChange={(e) => setCandAnswer(e.target.value)}
                  placeholder="填写经核对后的新口径说明，提交后将进入待人工审核队列"
                />
              </div>
              <div>
                <Button variant="primary" onClick={handleStageCandidate}>
                  <Sparkles size={14} style={{ marginRight: 6 }} />
                  存入知识候选区
                </Button>
              </div>
            </div>
          </Card>

          <Card title="候选审核队列" subtitle={`共 ${candidates.length} 条记录`}>
            <div className={styles.detailStack}>
              {candidates.map((item) => (
                <div key={item.candidate.candidateId} className={styles.revisionItem}>
                  <div className="between" style={{ marginBottom: 8 }}>
                    <strong style={{ fontSize: 14 }}>{item.candidate.title}</strong>
                    <div className={styles.badgeRow}>
                      <Badge tone="info">
                        {CANDIDATE_KIND_LABELS[item.candidate.kind]}
                      </Badge>
                      <Badge
                        tone={
                          item.candidate.status === 'approved_for_manual_enable'
                            ? 'good'
                            : item.candidate.status === 'rejected'
                              ? 'bad'
                              : 'warn'
                        }
                      >
                        {CANDIDATE_STATUS_LABELS[item.candidate.status]}
                      </Badge>
                      <Badge tone={item.skillEnabled ? 'good' : 'neutral'}>
                        {item.skillEnabled ? '已手动启用' : '未自动启用'}
                      </Badge>
                    </div>
                  </div>
                  <p
                    style={{
                      margin: '0 0 8px',
                      fontSize: 13,
                      color: 'var(--sub)',
                      whiteSpace: 'pre-line',
                      lineHeight: 1.55,
                    }}
                  >
                    {item.proposedAnswer}
                  </p>
                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--mut)',
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 12,
                      marginBottom: 10,
                    }}
                  >
                    <span>来源：{item.sourceDocumentRef}</span>
                    <span>原文档状态：只读未改动</span>
                    <span>版本：v{item.version}</span>
                    {item.distilledRule && (
                      <span>沉淀依据：{item.distilledRule.occurrenceCount} 次反复经验</span>
                    )}
                  </div>
                  <div className={styles.badgeRow}>
                    {item.candidate.status === 'candidate_pending_review' && (
                      <>
                        <Button
                          variant="primary"
                          onClick={() =>
                            handleReviewCandidate(item, 'approve_for_manual_enable')
                          }
                        >
                          人工审核通过（待手动启用）
                        </Button>
                        <Button
                          variant="ghost"
                          onClick={() => handleReviewCandidate(item, 'reject')}
                        >
                          驳回候选
                        </Button>
                      </>
                    )}
                    {item.candidate.status === 'approved_for_manual_enable' &&
                      !item.skillEnabled && (
                        <Button
                          variant="primary"
                          onClick={() => handleManualEnableCandidate(item)}
                        >
                          <ShieldCheck size={14} style={{ marginRight: 6 }} />
                          确认手动启用
                        </Button>
                      )}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

      {/* Tab 2: Diff-Only Change Viewer */}
      {activeTab === 'monitored-diffs' && (
        <div className={styles.detailStack}>
          <Card
            title="快速变化对比"
            subtitle="自动折叠未变化内容，仅显示实质差异"
          >
            <div className={styles.formGrid}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="diff-before">
                    上次监测内容
                  </label>
                  <textarea
                    id="diff-before"
                    className={styles.textarea}
                    value={diffBeforeText}
                    onChange={(e) => setDiffBeforeText(e.target.value)}
                  />
                </div>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="diff-after">
                    最新监测内容
                  </label>
                  <textarea
                    id="diff-after"
                    className={styles.textarea}
                    value={diffAfterText}
                    onChange={(e) => setDiffAfterText(e.target.value)}
                  />
                </div>
              </div>
              <div>
                <Button variant="primary" onClick={handleComputeDiff}>
                  <FileDiff size={14} style={{ marginRight: 6 }} />
                  只看实质变化
                </Button>
              </div>
            </div>
          </Card>

          <Card title="监测变化记录" subtitle={`共 ${diffs.length} 次对比`}>
            <div className={styles.detailStack}>
              {diffs.map((diff) => (
                <div key={diff.diffId} className={styles.revisionItem}>
                  <div className="between" style={{ marginBottom: 6 }}>
                    <strong>
                      {diff.sourceRef}（{diff.beforeVersionLabel} → {diff.afterVersionLabel}）
                    </strong>
                    <div className={styles.badgeRow}>
                      <Badge tone={diff.hasMeaningfulChanges ? 'warn' : 'good'}>
                        变化 {diff.changedOnlyCount} 项
                      </Badge>
                      <Badge tone="neutral">
                        已折叠未变化 {diff.unchangedSectionCount} 项
                      </Badge>
                    </div>
                  </div>
                  <p style={{ margin: '0 0 10px', fontSize: 12.5, color: 'var(--mut)' }}>
                    {diff.summaryText}
                  </p>
                  {diff.changes.map((chg) => (
                    <div
                      key={`${diff.diffId}-${chg.sectionKey}`}
                      style={{
                        border: '1px solid var(--line)',
                        borderRadius: 8,
                        padding: '9px 12px',
                        background: 'var(--bg)',
                        marginBottom: 8,
                      }}
                    >
                      <div className="between" style={{ marginBottom: 4 }}>
                        <strong style={{ fontSize: 13 }}>{chg.heading}</strong>
                        <Badge
                          tone={
                            chg.changeKind === 'added'
                              ? 'good'
                              : chg.changeKind === 'removed'
                                ? 'bad'
                                : 'info'
                          }
                        >
                          {chg.changeKind === 'added'
                            ? '新增条款'
                            : chg.changeKind === 'removed'
                              ? '已移除'
                              : '内容修改'}
                        </Badge>
                      </div>
                      {chg.beforeExcerpt && (
                        <div style={{ fontSize: 12.5, color: 'var(--bad)', marginBottom: 4 }}>
                          原内容：{chg.beforeExcerpt}
                        </div>
                      )}
                      {chg.afterExcerpt && (
                        <div style={{ fontSize: 12.5, color: 'var(--good)' }}>
                          新内容：{chg.afterExcerpt}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

      {/* Tab 3: Multi-Skill Comparison & Cross-Tool Capability Gap Detector */}
      {activeTab === 'skills-governance' && (
        <div className={styles.detailStack}>
          <Card title="多技能复用比选" subtitle="先比较覆盖度、能力就绪度与历史稳定性，再由人工确认">
            <div className={styles.formGrid}>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="need-summary">
                  业务需求描述
                </label>
                <input
                  id="need-summary"
                  className={styles.input}
                  value={needSummary}
                  onChange={(e) => setNeedSummary(e.target.value)}
                />
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="need-tags">
                  需求匹配标签（逗号分隔）
                </label>
                <input
                  id="need-tags"
                  className={styles.input}
                  value={needTagsInput}
                  onChange={(e) => setNeedTagsInput(e.target.value)}
                />
              </div>
              <div>
                <Button variant="primary" onClick={handleCompareSkills}>
                  开始多技能比选
                </Button>
              </div>
            </div>

            {comparisonReport && (
              <div style={{ marginTop: 14 }} className={styles.detailStack}>
                <div style={{ fontSize: 13, color: 'var(--sub)' }}>
                  {comparisonReport.comparisonSummary}
                </div>
                {comparisonReport.entries.map((entry) => (
                  <div key={entry.skillId} className={styles.revisionItem}>
                    <div className="between" style={{ marginBottom: 6 }}>
                      <strong>{entry.name}</strong>
                      <div className={styles.badgeRow}>
                        <Badge
                          tone={
                            entry.recommendation === 'recommended_reuse'
                              ? 'good'
                              : entry.recommendation === 'reusable_with_gaps'
                                ? 'warn'
                                : 'bad'
                          }
                        >
                          {RECOMMENDATION_LABELS[entry.recommendation]}
                        </Badge>
                        <Badge tone="info">综合评分 {entry.overallScore}</Badge>
                        <Badge tone="neutral">
                          {SKILL_STATUS_LABELS[entry.lifecycleStatus]}
                        </Badge>
                      </div>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--mut)', marginBottom: 6 }}>
                      需求覆盖 {entry.taskCoverageScore}% · 能力就绪 {entry.capabilityReadyScore}% · 稳定性 {entry.reliabilityScore}% · 复用成熟度 {entry.reuseMaturityScore}%
                    </div>
                    {entry.pros.length > 0 && (
                      <div style={{ fontSize: 12.5, color: 'var(--good)', marginBottom: 3 }}>
                        优势：{entry.pros.join('；')}
                      </div>
                    )}
                    {entry.cons.length > 0 && (
                      <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>
                        注意事项：{entry.cons.join('；')}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card
            title="跨工具切换前能力缺口检查"
            subtitle="切换前自动核查缺失工具、权限与运行能力"
          >
            <div className={styles.formGrid}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="gap-skill-select">
                    选择要切换的技能
                  </label>
                  <select
                    id="gap-skill-select"
                    className={styles.select}
                    value={selectedGapSkillId}
                    onChange={(e) => setSelectedGapSkillId(e.target.value)}
                  >
                    {skills.map((s) => (
                      <option key={s.skillId} value={s.skillId}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="gap-tool-select">
                    目标运行工具
                  </label>
                  <select
                    id="gap-tool-select"
                    className={styles.select}
                    value={selectedTargetToolId}
                    onChange={(e) => setSelectedTargetToolId(e.target.value)}
                  >
                    {toolProfiles.map((tool) => (
                      <option key={tool.toolId} value={tool.toolId}>
                        {tool.displayName}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <Button variant="primary" onClick={handleCheckCapabilityGaps}>
                  <ArrowRightLeft size={14} style={{ marginRight: 6 }} />
                  检查能力缺口
                </Button>
              </div>
            </div>

            {gapReport && (
              <div style={{ marginTop: 14 }} className={styles.revisionItem}>
                <div className="between" style={{ marginBottom: 8 }}>
                  <strong>
                    {gapReport.skillName}：{gapReport.sourceToolName} → {gapReport.targetToolName}
                  </strong>
                  <Badge tone={gapReport.switchReady ? 'good' : 'bad'}>
                    {gapReport.switchReady ? '体检通过 · 允许切换' : '存在缺口 · 禁止切换'}
                  </Badge>
                </div>
                <p style={{ margin: '0 0 8px', fontSize: 13, color: 'var(--sub)' }}>
                  {gapReport.summaryText}
                </p>
                {gapReport.remediationChecklist.length > 0 && (
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: 'var(--warn)' }}>
                    {gapReport.remediationChecklist.map((step, idx) => (
                      <li key={idx} style={{ marginBottom: 4 }}>
                        {step}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Card>
        </div>
      )}

      {/* Tab 4: Outcomes, Scoped Habit Memory & Reusable Collaboration Templates */}
      {activeTab === 'outcomes-templates' && (
        <div className={styles.detailStack}>
          <Card
            title="版本化工作成果定版"
            subtitle="与待跟进事项完全分离 · 原始台账只读不变"
          >
            <div className={styles.formGrid}>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="out-title">
                  成果标题
                </label>
                <input
                  id="out-title"
                  className={styles.input}
                  value={outcomeTitle}
                  onChange={(e) => setOutcomeTitle(e.target.value)}
                  placeholder="例如：月度客户报价复核定版结论"
                />
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="out-summary">
                  成果摘要
                </label>
                <input
                  id="out-summary"
                  className={styles.input}
                  value={outcomeSummary}
                  onChange={(e) => setOutcomeSummary(e.target.value)}
                  placeholder="简要说明本次定版成果的核心结论"
                />
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="out-body">
                  成果正文
                </label>
                <textarea
                  id="out-body"
                  className={styles.textarea}
                  value={outcomeBody}
                  onChange={(e) => setOutcomeBody(e.target.value)}
                  placeholder="粘贴通用助手产出的完整结果内容"
                />
              </div>
              <div>
                <Button variant="primary" onClick={handleDesignateOutcome}>
                  定为工作成果
                </Button>
              </div>
            </div>

            <div style={{ marginTop: 14 }} className={styles.detailStack}>
              {outcomes.map((item) => (
                <div key={item.outcome.outcomeId} className={styles.revisionItem}>
                  <div className="between" style={{ marginBottom: 6 }}>
                    <strong>{item.outcome.title}</strong>
                    <div className={styles.badgeRow}>
                      <Badge tone="good">版本 v{item.version}</Badge>
                      <Badge tone="info">独立于待跟进</Badge>
                      <Badge tone="neutral">原台账未改写</Badge>
                    </div>
                  </div>
                  <p style={{ margin: '0 0 6px', fontSize: 13, color: 'var(--sub)' }}>
                    {item.outcome.summary}
                  </p>
                  <div style={{ fontSize: 12, color: 'var(--mut)' }}>
                    更新于 {formatShortTime(item.outcome.updatedAt)} · 共留存 {item.versions.length} 个不可变版本
                  </div>
                </div>
              ))}
            </div>
          </Card>

          <Card
            title="受控工作习惯记忆"
            subtitle="仅限指定助手读取 · 严禁跨租户或跨商机泄漏"
          >
            <div className={styles.formGrid}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="hab-title">
                    习惯名称
                  </label>
                  <input
                    id="hab-title"
                    className={styles.input}
                    value={habitTitle}
                    onChange={(e) => setHabitTitle(e.target.value)}
                    placeholder="例如：周报先给三行结论"
                  />
                </div>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="hab-scope">
                    隔离范围
                  </label>
                  <select
                    id="hab-scope"
                    className={styles.select}
                    value={habitScopeKind}
                    onChange={(e) =>
                      setHabitScopeKind(e.target.value as HabitMemoryScopeKind)
                    }
                  >
                    <option value="project_only">仅当前项目</option>
                    <option value="opportunity_only">仅当前商机</option>
                    <option value="conversation_only">仅当前会话</option>
                  </select>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="hab-scope-id">
                    范围对象标识
                  </label>
                  <input
                    id="hab-scope-id"
                    className={styles.input}
                    value={habitScopeKind === 'project_only' ? projectId : habitScopeId}
                    onChange={(e) => setHabitScopeId(e.target.value)}
                    disabled={habitScopeKind === 'project_only'}
                  />
                </div>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="hab-bot-id">
                    指定授权助手
                  </label>
                  <input
                    id="hab-bot-id"
                    className={styles.input}
                    value={habitBotId}
                    onChange={(e) => setHabitBotId(e.target.value)}
                  />
                </div>
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="hab-instructions">
                  工作习惯说明
                </label>
                <textarea
                  id="hab-instructions"
                  className={styles.textarea}
                  value={habitInstructions}
                  onChange={(e) => setHabitInstructions(e.target.value)}
                  placeholder="描述输出格式、口径或排版偏好，切勿填入任何密码或密钥"
                />
              </div>
              <div>
                <Button variant="primary" onClick={handleCreateHabitMemory}>
                  <Lock size={14} style={{ marginRight: 6 }} />
                  保存受控习惯
                </Button>
              </div>
            </div>

            <div style={{ marginTop: 14 }} className={styles.detailStack}>
              {habitMemories.map((mem) => (
                <div key={mem.memoryId} className={styles.revisionItem}>
                  <div className="between" style={{ marginBottom: 6 }}>
                    <strong>{mem.title}</strong>
                    <div className={styles.badgeRow}>
                      <Badge tone="info">{SCOPE_LABELS[mem.scopeKind]}</Badge>
                      <Badge tone="good">
                        仅授权 {mem.authorizedBotIds.length} 个助手
                      </Badge>
                    </div>
                  </div>
                  <p style={{ margin: '0 0 6px', fontSize: 13, color: 'var(--sub)' }}>
                    {mem.habitInstructions}
                  </p>
                  <div style={{ fontSize: 12, color: 'var(--mut)' }}>
                    作用对象：{mem.scopeId} · 已授权助手：{mem.authorizedBotIds.join('、')}
                  </div>
                </div>
              ))}
            </div>
          </Card>

          <Card
            title="可复用协作顺序模板"
            subtitle="自动剥离权限、历史与凭据 · 下次由本人手动启动"
          >
            <div className={styles.formGrid}>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="tpl-name">
                  协作模板名称
                </label>
                <input
                  id="tpl-name"
                  className={styles.input}
                  value={tplName}
                  onChange={(e) => setTplName(e.target.value)}
                  placeholder="例如：月度商机复核与方案草拟顺序"
                />
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="tpl-desc">
                  协作顺序说明
                </label>
                <input
                  id="tpl-desc"
                  className={styles.input}
                  value={tplDescription}
                  onChange={(e) => setTplDescription(e.target.value)}
                  placeholder="说明各环节衔接方式与人工复核节点"
                />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="tpl-step-1">
                    第一步名称
                  </label>
                  <input
                    id="tpl-step-1"
                    className={styles.input}
                    value={tplFirstStepTitle}
                    onChange={(e) => setTplFirstStepTitle(e.target.value)}
                  />
                </div>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="tpl-step-2">
                    第二步名称
                  </label>
                  <input
                    id="tpl-step-2"
                    className={styles.input}
                    value={tplSecondStepTitle}
                    onChange={(e) => setTplSecondStepTitle(e.target.value)}
                  />
                </div>
              </div>
              <div>
                <Button variant="primary" onClick={handleSaveCollabTemplate}>
                  <GitBranch size={14} style={{ marginRight: 6 }} />
                  保存为可复用模板
                </Button>
              </div>
            </div>

            <div style={{ marginTop: 14 }} className={styles.detailStack}>
              {collabTemplates.map((tpl) => (
                <div key={tpl.templateId} className={styles.revisionItem}>
                  <div className="between" style={{ marginBottom: 6 }}>
                    <strong>
                      {tpl.name}（v{tpl.version}）
                    </strong>
                    <div className={styles.badgeRow}>
                      <Badge tone="good">已剥离权限与历史</Badge>
                      <Badge tone="info">仅手动启动</Badge>
                    </div>
                  </div>
                  <p style={{ margin: '0 0 8px', fontSize: 13, color: 'var(--sub)' }}>
                    {tpl.description}
                  </p>
                  <div style={{ fontSize: 12, color: 'var(--mut)', marginBottom: 8 }}>
                    步骤：{tpl.steps.map((s) => `${s.stepOrder}. ${s.title}`).join(' → ')}
                  </div>
                  <Button
                    variant="default"
                    onClick={() => handlePrepareManualLaunch(tpl)}
                  >
                    生成手动启动清单
                  </Button>
                </div>
              ))}

              {manualLaunchPlan && (
                <div
                  style={{
                    border: '1px solid var(--info)',
                    background: 'var(--infoBg)',
                    borderRadius: 10,
                    padding: '12px 14px',
                    fontSize: 13,
                  }}
                >
                  <strong>
                    已就绪待手动启动（共 {manualLaunchPlan.steps.length} 步 · 零继承历史权限）
                  </strong>
                  <div style={{ marginTop: 4, color: 'var(--sub)' }}>
                    {manualLaunchPlan.steps
                      .map((s) => `${s.stepOrder}. ${s.title}（${s.roleLabel}）`)
                      .join(' → ')}
                  </div>
                </div>
              )}
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
