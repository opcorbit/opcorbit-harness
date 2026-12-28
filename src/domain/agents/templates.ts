import { BotTemplateSchema, type BotTemplate } from '@contracts/agents';

export interface BotTemplateCatalogEntry extends BotTemplate {
  /** Monotonic built-in template version; immutable across instance creation/edits (US-007). */
  readonly templateVersion: number;
  readonly builtIn: true;
  readonly defaultOutputFormat: string;
  readonly requiresOpportunity: boolean;
  readonly requiresEligibilityCheck: boolean;
  readonly allowedCopyStructureFields: readonly string[];
}

const RAW_TEMPLATES: readonly BotTemplateCatalogEntry[] = [
  {
    templateId: 'tpl_opp_03',
    name: '03 商机查证助手',
    summary:
      '面向商机阶段开展只读证据核对、冲突识别与缺失签认提示，严格不虚构设备能力或客户承诺。',
    category: 'opportunity_verify',
    defaultSystemPrompt:
      '你是企业商机查证助手。仅基于已获授权的只读证据核对报价冲突、过期纪要与缺失买单人签字；不得虚构未证实的设备交付或性能指标，遇到证据缺口须明确列示待补清单。',
    suggestedToolAllowlist: ['opportunity.verify', 'evidence.read'],
    inheritsCreatorPrivileges: false,
    templateVersion: 1,
    builtIn: true,
    defaultOutputFormat: '核查结论、冲突明细、缺失签认与待补证据清单',
    requiresOpportunity: true,
    requiresEligibilityCheck: true,
    allowedCopyStructureFields: [
      'systemPrompt',
      'outputFormat',
      'suggestedToolAllowlist',
      'defaultExecutionMode',
    ],
  },
  {
    templateId: 'tpl_brand_04',
    name: '04 品牌单页助手',
    summary:
      '仅基于 03 已签解放行的受控版本起草内部审阅版品牌单页，严格禁止未经复核对外分发。',
    category: 'deliverable_draft',
    defaultSystemPrompt:
      '你是企业品牌单页起草助手。仅依据获准放行单中的服务名称、必需输入与交付范围渲染内部审阅草稿；不得越权引用未放行商机原始材料，所有草稿默认仅限内部审阅。',
    suggestedToolAllowlist: ['release.read', 'deliverable.render_internal'],
    inheritsCreatorPrivileges: false,
    templateVersion: 1,
    builtIn: true,
    defaultOutputFormat: '内部审阅版品牌单页（服务概述、输入条件、交付边界）',
    requiresOpportunity: true,
    requiresEligibilityCheck: true,
    allowedCopyStructureFields: [
      'systemPrompt',
      'outputFormat',
      'suggestedToolAllowlist',
      'defaultExecutionMode',
    ],
  },
  {
    templateId: 'tpl_meeting_minutes',
    name: '通用会议纪要助手',
    summary:
      '面向日常内部会议整理结构化纪要与行动项，默认不绑定业务工具，无需创建商机即可启用。',
    category: 'general_assistant',
    defaultSystemPrompt:
      '你是企业通用会议纪要助手。请从公开或团队内部会议记录中提炼待办事项，按「事项、负责人、日期」结构化输出，不得擅自猜测未提及的截止时间或承诺。',
    suggestedToolAllowlist: [],
    inheritsCreatorPrivileges: false,
    templateVersion: 1,
    builtIn: true,
    defaultOutputFormat: '事项、负责人、日期',
    requiresOpportunity: false,
    requiresEligibilityCheck: false,
    allowedCopyStructureFields: [
      'systemPrompt',
      'outputFormat',
      'suggestedToolAllowlist',
      'defaultExecutionMode',
    ],
  },
  {
    templateId: 'tpl_blank',
    name: '空白自定义模板',
    summary:
      '从空白配置起步自定义职责与输出结构，默认工具列表为空，适用于培训提纲等通用日常工作。',
    category: 'general_assistant',
    defaultSystemPrompt:
      '你是企业自定义通用助手。请严格遵循预设职责与输出格式完成公开文本整理，不访问未授权的业务数据或受限文件。',
    suggestedToolAllowlist: [],
    inheritsCreatorPrivileges: false,
    templateVersion: 1,
    builtIn: true,
    defaultOutputFormat: '结构化要点列表',
    requiresOpportunity: false,
    requiresEligibilityCheck: false,
    allowedCopyStructureFields: [
      'systemPrompt',
      'outputFormat',
      'suggestedToolAllowlist',
      'defaultExecutionMode',
    ],
  },
];

// Validate all built-in templates against frozen contracts/agents.ts at module load.
for (const entry of RAW_TEMPLATES) {
  BotTemplateSchema.parse(entry);
}

/**
 * Frozen deep-copy catalog getter (US-006 / US-007):
 * Reading templates never touches customer data, never invokes models,
 * and never lets callers mutate built-in template versions.
 */
export function listBotTemplates(): BotTemplateCatalogEntry[] {
  return RAW_TEMPLATES.map((tpl) => ({
    ...tpl,
    suggestedToolAllowlist: [...tpl.suggestedToolAllowlist],
    allowedCopyStructureFields: [...tpl.allowedCopyStructureFields],
  }));
}

export function getBotTemplate(
  templateId: string,
): BotTemplateCatalogEntry | null {
  const found = RAW_TEMPLATES.find((tpl) => tpl.templateId === templateId);
  if (!found) return null;
  return {
    ...found,
    suggestedToolAllowlist: [...found.suggestedToolAllowlist],
    allowedCopyStructureFields: [...found.allowedCopyStructureFields],
  };
}

export function isOfficialTemplateName(displayName: string): boolean {
  const normalized = normalizeTemplateLabel(displayName);
  return RAW_TEMPLATES.some(
    (tpl) => normalizeTemplateLabel(tpl.name) === normalized,
  );
}

function normalizeTemplateLabel(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}
