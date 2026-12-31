import type {
  AttachmentSelection, ContextRecord, EvidenceRecord, PlanRecord, RunRecord, TurnRef,
} from '../types';

export const turn: TurnRef = {
  projectId: null, botId: 'bot-research', conversationId: 'conversation-trials',
  messageId: 'message-answer', revision: 1,
};

export const attachmentRows: AttachmentSelection & { readonly label: string } = {
  attachmentId: 'attachment-registration', messageId: 'message-upload', revision: 1, sheetId: 'sheet-registration',
  selectionId: 'registration-rows-2-21', range: { kind: 'rows', from: 2, to: 21 },
  label: '报名汇总 · 第 2–21 行',
};

export const attachmentCells: AttachmentSelection & { readonly label: string } = {
  attachmentId: 'attachment-shifts', messageId: 'message-upload', revision: 1, sheetId: 'sheet-shifts',
  selectionId: 'shifts-cells-b2-c3', range: { kind: 'cells', a1: 'B2:C3' }, label: '本周排班 · B2:C3',
};

export const evidence: EvidenceRecord = {
  turn, answerComplete: true,
  items: [
    { id: 'evidence-registration', ordinal: 1, name: '试用报名表.xlsx', state: 'readable', target: attachmentRows,
      locationLabel: attachmentRows.label, fact: '本次共有 20 家客户报名，老客户 13 家，新客户 7 家。' },
    { id: 'evidence-shifts', ordinal: 2, name: '支持排班.xlsx', state: 'readable', target: attachmentCells,
      locationLabel: attachmentCells.label, fact: '2 位支持人员，每人各有 3 个名额，本周共能跟进 6 家客户。' },
  ],
  judgment: '根据 13:7 的报名比例，将 6 个名额分为 4 家老客户和 2 家新客户。\n还可以按客户行业或可用时间分组。',
  gaps: '表中没有客户可参加的日期，无法确认首批名单。',
};

export const run: RunRecord = {
  run: { ...turn, messageId: 'message-suggestion', runId: 'synthetic-run-01' },
  title: '整理一页试用建议', status: { state: 'running' }, elapsedMs: 12_000, canStop: true,
  scopeLabel: '范围限于生成草稿，未获准发送邀请。',
  steps: [
    { id: 'input', status: 'done', title: '读取本轮要求', detail: '本次对话与 2 份附件' },
    { id: 'validate', status: 'done', title: '核对名额和分组', detail: '6 个名额 · 4 家老客户 · 2 家新客户' },
    { id: 'prepare', status: 'running', title: '正在整理建议稿', detail: '生成一页供复核的内容' },
    { id: 'deliver', status: 'pending', title: '等待交付', detail: '草稿会出现在原对话里' },
  ],
  connectionLabel: '团队 API', modelLabel: '自动选择 · 待回执核对',
  usage: { state: 'pending', reason: '等待计量回执' },
  continuityNote: '进度会同步到首页「继续工作」。需要你补充信息时，收件箱会提醒你。',
};

export const plan: PlanRecord = {
  turn: run.run, id: 'plan-01', revision: 1, artifactTitle: '首批试用建议', artifactRevisionLabel: '草稿 v1',
  projects: [
    { id: 'project-01', label: 'OpcOrbit', assignees: [
      { id: 'assignee-ops', label: '运营助理' }, { id: 'assignee-research', label: '研究员' },
    ] },
    { id: 'project-02', label: '备用项目', assignees: [{ id: 'assignee-alt', label: '项目管理员' }] },
  ],
  initialProjectId: 'project-01', initiallySelectedIds: ['task-dates', 'task-list'],
  tasks: [
    { id: 'task-dates', title: '核实客户可参加的日期', ownerId: 'assignee-ops',
      dueDate: '2026-12-31', scheduleLabel: '明天 10:00 前', scope: '汇总每家可参加的日期。' },
    { id: 'task-list', title: '准备首批候选名单', ownerId: 'assignee-research',
      dueDate: null, scheduleLabel: '日期核实后', scope: '根据名额和日期整理候选名单。' },
    { id: 'task-mail', title: '撰写客户邀请邮件', ownerId: null, dueDate: null, scope: '只写草稿。' },
  ],
  carry: [{ id: 'carry-summary', label: '建议稿中的分组结论', preview: '4 家老客户和 2 家新客户。' }],
  capability: { state: 'connected' },
};

export const context: ContextRecord = {
  conversation: turn, revision: 3, identity: { botName: '研究员', spaceLabel: '个人空间' },
  items: [
    { id: 'context-thread', kind: 'conversation', label: '当前对话', detail: '2 轮 · 查看消息',
      messages: [{ id: 'message-answer', label: '试用名额' }, { id: 'message-suggestion', label: '建议草稿' }],
      initialMessageIds: ['message-answer', 'message-suggestion', 'forbidden-other-thread'] },
    { id: 'context-rows', kind: 'attachment', label: '试用报名表.xlsx', initialSelectionId: attachmentRows.selectionId,
      selections: [attachmentRows, { ...attachmentRows, selectionId: 'registration-rows-4-5',
        range: { kind: 'rows', from: 4, to: 5 }, label: '报名汇总 · 第 4–5 行' }] },
    { id: 'context-cells', kind: 'attachment', label: '支持排班.xlsx', initialSelectionId: attachmentCells.selectionId,
      selections: [attachmentCells] },
    { id: 'context-knowledge', kind: 'knowledge', label: '调研方法库', detail: '个人空间 · 本轮不使用',
      knowledgeId: 'knowledge-research', revision: 2 },
  ],
  initiallySelectedIds: ['context-thread', 'context-rows', 'context-cells'],
  applyCapability: { state: 'connected' }, attachmentCapability: { state: 'connected' },
};
