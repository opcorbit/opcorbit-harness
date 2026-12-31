import type { ChatBot, ChatMessage, ChatMessageRef, ChatSuggestion } from '../index';

export const researcher = { id: 'research', label: '研究员', glyph: 'book' } satisfies ChatBot;
export const engineer = { id: 'engineer', label: '工程师', glyph: 'code', tone: 'orange' } satisfies ChatBot;
export const otherBots: readonly ChatBot[] = [
  { id: 'cos', label: '幕僚长', glyph: 'sparkles', tone: 'violet' },
  researcher,
  { id: 'product', label: '产品经理', glyph: 'layout', tone: 'green' },
  engineer,
];
export const suggestions: readonly ChatSuggestion[] = [
  { id: 'verify', label: '核查一份资料', text: '请核查这份资料，并说明需要补齐的依据。', icon: 'document' },
  { id: 'compare', label: '对比两种方案', text: '请比较这两种方案的适用条件和主要风险。', icon: 'compare' },
  { id: 'outline', label: '拟一份调研提纲', text: '请拟一份调研提纲，列出需要验证的问题。', icon: 'checklist' },
];
const ref = (messageId: string, turnId: string): ChatMessageRef => ({
  botId: researcher.id, conversationId: 'trial', messageId, turnId, runId: `run-${turnId}`,
});
const text = (value: string, emphasis = false) => ({ kind: 'text' as const, text: value, emphasis });
const citation = (citationId: string) => ({ kind: 'citation' as const, citationId });
const signupSelection = { label: '第 3–9 行', startLine: 3, endLine: 9 };
const rosterSelection = { label: '第 2–4 行', startLine: 2, endLine: 4 };
export const caseMessages: readonly ChatMessage[] = [
  {
    source: ref('m1', 't1'), role: 'user', day: '今天',
    attachments: [
      { id: 'signup', name: '试用报名表.xlsx', kind: 'table', availability: 'available' },
      { id: 'roster', name: '支持排班.xlsx', kind: 'table', availability: 'available' },
    ],
    blocks: [[text('根据这两份表，本周能支持多少家客户？首批怎么选？')]],
  },
  {
    source: ref('m2', 't1'), role: 'assistant', day: '今天',
    time: { iso: '2026-12-30T09:13:00+08:00', label: '09:13' },
    citations: [
      { id: 'c1', number: 1, label: '试用报名表', attachmentId: 'signup', selection: signupSelection },
      { id: 'c2', number: 2, label: '支持排班', attachmentId: 'roster', selection: rosterSelection },
    ],
    blocks: [
      [text('本周可以支持 6 家，建议选 4 家老客户和 2 家新客户。', true)],
      [text('共有 20 家报名，其中 13 家老客户、7 家新客户。'), citation('c1')],
      [text('本周有 2 人值班，每人最多跟进 3 家，因此上限是 6 家。'), citation('c2')],
      [text('按报名比例分配，既能验证老客户的使用习惯，也能观察新客户首次上手的体验。')],
    ],
  },
  {
    source: ref('m3', 't2'), role: 'user', day: '今天',
    blocks: [[text('按这个比例整理成一页建议稿，先别联系客户。')]],
  },
  {
    source: ref('m4', 't2'), role: 'assistant', day: '今天',
    time: { iso: '2026-12-30T09:15:00+08:00', label: '09:15' },
    blocks: [[text('建议稿已整理好。名额和分组供你确认，尚未联系客户。')]],
    result: { id: 'result-trial', title: '首批试用建议', revision: 'v1', subtitle: '草稿 v1 · 1 页' },
  },
];
