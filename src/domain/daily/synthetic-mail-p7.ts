import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  SyntheticMailOverdueTierSchema,
  SyntheticMailThreadSchema,
  type SyntheticMailThread,
} from '@contracts/extended-w3';

export type SyntheticMailOverdueTier = z.infer<
  typeof SyntheticMailOverdueTierSchema
>;
import {
  ActorIdSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from '@contracts/identity';

/**
 * Wave 3 · Slot 6 · P7 Synthetic Mail & Stop-Follow-Up Gate (`US-146..149`, RC3)
 *
 * HARD SAFETY REDLINE:
 * - Operates STRICTLY on synthetic fixtures (`syntheticOnly: true`).
 * - Final outbound exit gate permanently enforces `externalSendBlocked: true`:
 *   ZERO real emails, forwards, external mailbox writes, or calendar invites
 *   ever leave the system.
 * - Do-not-contact (`禁联`) + alias-thread stop gate propagates atomically
 *   across all verified aliases & threads for a canonical contact while keeping
 *   independent contacts unaffected.
 */

export class SyntheticMailDomainError extends Error {
  readonly code: string;
  readonly httpStatus: 401 | 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 401 | 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'SyntheticMailDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export const SyntheticMailTriageCategorySchema = z.enum([
  'priority_action_required',
  'uncertain_human_review',
  'newsletter_promotion',
  'automated_system_notification',
  'explicitly_excluded_or_dnc',
]);

export type SyntheticMailTriageCategory = z.infer<
  typeof SyntheticMailTriageCategorySchema
>;

export const ContactIdentityStatusSchema = z.enum([
  'verified',
  'unverified',
  'ambiguous',
]);

export type ContactIdentityStatus = z.infer<typeof ContactIdentityStatusSchema>;

export const SyntheticMailMessageInputSchema = z.object({
  messageId: z.string().min(3).max(128),
  threadId: z.string().min(4).max(128),
  conversationKey: z.string().min(3).max(128),
  contactId: z.string().min(3).max(128),
  contactDisplayName: z.string().min(1).max(160),
  senderAlias: z.string().min(3).max(160),
  knownContactAliases: z.array(z.string().min(3).max(160)).default([]),
  identityStatus: ContactIdentityStatusSchema.default('verified'),
  subject: z.string().min(1).max(240),
  snippet: z.string().min(1).max(1000),
  stageLabel: z.string().min(1).max(120).default('待确认'),
  ownerActorId: ActorIdSchema,
  deadlineAt: IsoTimestampSchema.nullable().default(null),
  suggestedNextStep: z.string().min(1).max(300).default('人工核对依据后决定下一步'),
  whitelisted: z.boolean().default(false),
  explicitlyExcluded: z.boolean().default(false),
  doNotContact: z.boolean().default(false),
  chainComplete: z.boolean().default(true),
  authorized: z.boolean().default(true),
  lastValidOutboundAt: IsoTimestampSchema.nullable().default(null),
  latestValidInboundReplyAt: IsoTimestampSchema.nullable().default(null),
  categoryHint: SyntheticMailTriageCategorySchema.optional(),
  foldReasonHint: z.string().min(1).max(240).optional(),
  receivedAt: IsoTimestampSchema,
});

export type SyntheticMailMessageInput = z.infer<
  typeof SyntheticMailMessageInputSchema
>;

export interface CanonicalContactRecord {
  tenantId: string;
  contactId: string;
  displayName: string;
  primaryMailboxAlias: string;
  verifiedAliases: string[];
  aliasThreadIds: string[];
  doNotContact: boolean;
  doNotContactReason: string | null;
  doNotContactAt: string | null;
  stopGateEpoch: number;
}

export interface TriagedMailThreadRecord {
  threadId: string;
  tenantId: string;
  projectId: string;
  conversationKey: string;
  contactId: string;
  contactDisplayName: string;
  primaryMailboxAlias: string;
  senderAlias: string;
  identityStatus: ContactIdentityStatus;
  subject: string;
  stageLabel: string;
  ownerActorId: string;
  mergedMessageIds: string[];
  category: SyntheticMailTriageCategory;
  isPrioritySelected: boolean;
  folded: boolean;
  foldedReason: string | null;
  recoverable: true;
  triageReason: string;
  deadlineAt: string | null;
  nextStep: string;
  whitelisted: boolean;
  explicitlyExcluded: boolean;
  chainComplete: boolean;
  authorized: boolean;
  lastValidOutboundAt: string | null;
  latestValidInboundReplyAt: string | null;
  deferredUntilAt: string | null;
  followUpDraftAllowed: boolean;
  manualOutcomeNote: string | null;
  contractThread: SyntheticMailThread;
  syntheticOnly: true;
  externalSendBlocked: true;
  workbenchViewOnly: true;
  mailboxDirectOps: 0;
  updatedAt: string;
}

export interface MailTriageResult {
  tenantId: string;
  projectId: string;
  totalThreads: number;
  prioritySelectedCount: number;
  uncertainCount: number;
  foldedNoiseCount: number;
  excludedOrDncCount: number;
  threads: TriagedMailThreadRecord[];
  workbenchViewOnly: true;
  mailboxDirectOps: 0;
  externalSendBlocked: true;
  externalEmailsSent: 0;
  triagedAt: string;
}

export const DraftEvidenceItemSchema = z.object({
  evidenceId: z.string().min(3).max(128),
  title: z.string().min(1).max(200),
  evidenceVersion: z.number().int().positive(),
  digestSha256: Sha256HexSchema,
  excerpt: z.string().min(1).max(600),
  verified: z.boolean().default(true),
});

export type DraftEvidenceItem = z.infer<typeof DraftEvidenceItemSchema>;

export type MailDraftStatus =
  | 'pending_review'
  | 'approved_internal_only'
  | 'returned_for_revision'
  | 'held'
  | 'abandoned'
  | 'invalidated_source_changed'
  | 'stale_reply_received'
  | 'blocked_do_not_contact'
  | 'blocked_unauthorized';

export interface LockScreenNotificationPreview {
  lowSensitivityOnly: true;
  badgeText: string;
  summaryText: string;
  containsSensitiveBody: false;
  containsRecipientAddress: false;
}

export interface SyntheticMailDraftRecord {
  draftId: string;
  tenantId: string;
  projectId: string;
  threadId: string;
  contactId: string;
  recipientAlias: string;
  draftVersion: number;
  draftDigestSha256: string;
  subject: string;
  bodyText: string;
  nextOwnerActorId: string;
  evidenceItems: DraftEvidenceItem[];
  invalidatedEvidenceIds: string[];
  pendingFacts: string[];
  lockScreenPreview: LockScreenNotificationPreview;
  status: MailDraftStatus;
  approvedDraftVersion: number | null;
  approvedByActorId: string | null;
  approvedAt: string | null;
  reviewDecisionNote: string | null;
  stopGateEpochAtCreation: number;
  syntheticOnly: true;
  externalSendBlocked: true;
  externalEmailsSent: 0;
  externalForwardsCount: 0;
  externalMailboxWrites: 0;
  calendarInvitesSent: 0;
  createdAt: string;
  updatedAt: string;
}

export interface OverdueEvaluationItem {
  threadId: string;
  contactId: string;
  contactDisplayName: string;
  primaryMailboxAlias: string;
  stageLabel: string;
  ownerActorId: string;
  overdueTier: SyntheticMailOverdueTier;
  hoursSinceLastResponse: number;
  disposition:
    | 'overdue_actionable'
    | 'on_time'
    | 'replied_no_followup'
    | 'skipped_incomplete_or_unauthorized'
    | 'blocked_do_not_contact'
    | 'pending_identity_verification';
  reason: string;
  actionMode: 'none' | 'remind_only' | 'internal_draft_created';
  createdDraftId: string | null;
  remindersGenerated: number;
  contractThread: SyntheticMailThread;
  externalSendBlocked: true;
  externalEmailsSent: 0;
}

export interface OverdueEvaluationReport {
  tenantId: string;
  projectId: string;
  evaluatedAt: string;
  overdue72hCount: number;
  overdue7dCount: number;
  blockedByDncCount: number;
  skippedCount: number;
  items: OverdueEvaluationItem[];
  externalSendBlocked: true;
  externalEmailsSent: 0;
}

export type ExitGateBlockReason =
  | 'EXTERNAL_SEND_HARD_FORBIDDEN'
  | 'DO_NOT_CONTACT_ACTIVE'
  | 'EXPLICITLY_EXCLUDED'
  | 'REPLY_RECEIVED_CROSS_THREAD'
  | 'SOURCE_INVALIDATED'
  | 'DRAFT_NOT_VALID'
  | 'REVOKED_OR_STALE_CONTROL_EPOCH'
  | 'DEFERRED_UNTIL_LATER'
  | 'UNKNOWN_DELIVERY_STATE_NO_RETRY'
  | 'IDENTITY_UNVERIFIED'
  | 'STOP_GATE_EPOCH_STALE';

export interface OutboundExitGateDecision {
  gateCheckId: string;
  tenantId: string;
  projectId: string;
  threadId: string;
  contactId: string;
  recipientAlias: string;
  draftId: string | null;
  requestedAction:
    | 'internal_reminder'
    | 'internal_draft_ready'
    | 'external_email_send'
    | 'external_forward'
    | 'external_mailbox_draft_write'
    | 'external_calendar_invite';
  allowedInternalAction: boolean;
  blocked: boolean;
  blockReason: ExitGateBlockReason | null;
  stopGateEpochChecked: number;
  remindersDispatched: number;
  syntheticOnly: true;
  externalSendBlocked: true;
  externalEmailsSent: 0;
  externalForwardsCount: 0;
  externalMailboxWrites: 0;
  calendarInvitesSent: 0;
  checkedAt: string;
}

function normalizeAlias(alias: string): string {
  return alias.trim().toLowerCase();
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function buildLockScreenPreview(threadId: string): LockScreenNotificationPreview {
  return {
    lowSensitivityOnly: true,
    badgeText: 'OpcOrbit 合成邮件提醒',
    summaryText: `有 1 条待审重要事项（${threadId}），请解锁后进入工作台核对依据。`,
    containsSensitiveBody: false,
    containsRecipientAddress: false,
  };
}

function classifySyntheticMessage(msg: SyntheticMailMessageInput): {
  category: SyntheticMailTriageCategory;
  folded: boolean;
  foldedReason: string | null;
  triageReason: string;
} {
  if (msg.doNotContact || msg.explicitlyExcluded) {
    return {
      category: 'explicitly_excluded_or_dnc',
      folded: true,
      foldedReason: msg.doNotContact
        ? '联系人已标记禁联（跨线程与别名生效）'
        : '明确排除对象，不产生任何跟进草稿',
      triageReason: msg.doNotContact
        ? '禁联红线生效，已阻断全部催办与草稿'
        : '已列入明确排除名单，仅留只读归档',
    };
  }

  if (msg.categoryHint) {
    switch (msg.categoryHint) {
      case 'priority_action_required':
        return {
          category: 'priority_action_required',
          folded: false,
          foldedReason: null,
          triageReason:
            msg.foldReasonHint ??
            `涉及关键履约/报价确认（阶段：${msg.stageLabel}），需优先核对依据并决定下一步`,
        };
      case 'uncertain_human_review':
        return {
          category: 'uncertain_human_review',
          folded: false,
          foldedReason: null,
          triageReason:
            msg.foldReasonHint ?? '归属或意图尚不明确，保留待人工查看，不自动起草',
        };
      case 'newsletter_promotion':
        return {
          category: 'newsletter_promotion',
          folded: true,
          foldedReason:
            msg.foldReasonHint ?? '判定为营销/周报订阅噪音，已折叠（可随时找回并纠偏）',
          triageReason: '低优先级外部订阅邮件，默认折叠降噪',
        };
      case 'automated_system_notification':
        return {
          category: 'automated_system_notification',
          folded: true,
          foldedReason:
            msg.foldReasonHint ?? '判定为自动系统通知，已折叠（可随时找回并纠偏）',
          triageReason: '自动系统回执类通知，无需回复',
        };
      case 'explicitly_excluded_or_dnc':
        return {
          category: 'explicitly_excluded_or_dnc',
          folded: true,
          foldedReason:
            msg.foldReasonHint ?? '明确排除对象，已折叠并禁止跟进草稿',
          triageReason: '明确排除对象，不产生催办',
        };
    }
  }

  const combined = `${msg.subject} ${msg.snippet}`.toLowerCase();
  if (
    combined.includes('unsubscribe') ||
    combined.includes('newsletter') ||
    combined.includes('促销') ||
    combined.includes('周刊')
  ) {
    return {
      category: 'newsletter_promotion',
      folded: true,
      foldedReason: '命中订阅/推广噪音规则，已折叠（支持人工恢复与纠偏）',
      triageReason: '营销或订阅类邮件',
    };
  }
  if (
    combined.includes('noreply') ||
    combined.includes('自动通知') ||
    combined.includes('系统提醒') ||
    combined.includes('receipt')
  ) {
    return {
      category: 'automated_system_notification',
      folded: true,
      foldedReason: '命中系统自动通知规则，已折叠（支持人工恢复与纠偏）',
      triageReason: '系统自动通知',
    };
  }
  if (
    combined.includes('报价') ||
    combined.includes('合同') ||
    combined.includes('确认') ||
    combined.includes('截止') ||
    combined.includes('付款')
  ) {
    return {
      category: 'priority_action_required',
      folded: false,
      foldedReason: null,
      triageReason: `命中重要业务信号（阶段：${msg.stageLabel}），按线程归并优先呈现`,
    };
  }
  return {
    category: 'uncertain_human_review',
    folded: false,
    foldedReason: null,
    triageReason: '无法确定是否需要业务跟进，保留给人工确认',
  };
}

/**
 * Generates the canonical 7-thread synthetic mail fixture for US-146..149:
 * - Exactly 2 of 7 selected as `priority_action_required`
 * - 1 `uncertain_human_review`
 * - 1 `newsletter_promotion` (folded with recoverable reason)
 * - 1 `automated_system_notification` (folded with recoverable reason)
 * - 2 `explicitly_excluded_or_dnc` / alias-linked threads for DNC testing
 */
export function createDefaultSevenThreadFixture(params: {
  ownerActorId?: string;
  baseTimeIso?: string;
} = {}): SyntheticMailMessageInput[] {
  const owner = params.ownerActorId ?? 'approver_a';
  const baseMs = Date.parse(params.baseTimeIso ?? '2026-12-28T09:00:00.000Z');
  const hoursAgo = (h: number) => new Date(baseMs - h * 3600_000).toISOString();

  return [
    {
      messageId: 'msg_p7_01',
      threadId: 'thr_p7_priority_72h',
      conversationKey: 'conv_alpha_quote',
      contactId: 'cnt_alpha_buyer',
      contactDisplayName: '华东试点客户·林经理（合成）',
      senderAlias: 'lin.buyer@synth-alpha.invalid',
      knownContactAliases: ['lin.buyer@synth-alpha.invalid', 'lin.alt@synth-alpha.invalid'],
      identityStatus: 'verified',
      subject: '【重要】关于试点报价条款与验收节点确认',
      snippet: '已收到报价草案 V1，请核对 SLA 交付周期并在周三前给书面答复。',
      stageLabel: '报价核对中',
      ownerActorId: owner,
      deadlineAt: new Date(baseMs + 24 * 3600_000).toISOString(),
      suggestedNextStep: '核对 03 证据摘要后审阅内部回复草稿（不自动外发）',
      whitelisted: true,
      explicitlyExcluded: false,
      doNotContact: false,
      chainComplete: true,
      authorized: true,
      lastValidOutboundAt: hoursAgo(80), // > 72h overdue
      latestValidInboundReplyAt: null,
      categoryHint: 'priority_action_required',
      receivedAt: hoursAgo(82),
    },
    {
      messageId: 'msg_p7_02',
      threadId: 'thr_p7_priority_7d',
      conversationKey: 'conv_beta_contract',
      contactId: 'cnt_beta_procurement',
      contactDisplayName: '华南渠道合作方·周总监（合成）',
      senderAlias: 'zhou.proc@synth-beta.invalid',
      knownContactAliases: ['zhou.proc@synth-beta.invalid'],
      identityStatus: 'verified',
      subject: '【重要】合同附件盖章进度与回款里程碑确认',
      snippet: '法务正在终审，若本周仍未确认付款节点请及时内部评估。',
      stageLabel: '签约待确认',
      ownerActorId: owner,
      deadlineAt: new Date(baseMs + 48 * 3600_000).toISOString(),
      suggestedNextStep: '核查 7 天超期状态，选择仅提醒或生成内部草稿',
      whitelisted: true,
      explicitlyExcluded: false,
      doNotContact: false,
      chainComplete: true,
      authorized: true,
      lastValidOutboundAt: hoursAgo(180), // > 168h (7d) overdue
      latestValidInboundReplyAt: null,
      categoryHint: 'priority_action_required',
      receivedAt: hoursAgo(182),
    },
    {
      messageId: 'msg_p7_03',
      threadId: 'thr_p7_uncertain_03',
      conversationKey: 'conv_gamma_inquiry',
      contactId: 'cnt_gamma_unknown',
      contactDisplayName: '未确认联系人·陈先生（合成）',
      senderAlias: 'chen.maybe@synth-gamma.invalid',
      knownContactAliases: ['chen.maybe@synth-gamma.invalid'],
      identityStatus: 'unverified',
      subject: '咨询一下你们最近的合作资料',
      snippet: '看到朋友转的资料，想先随便了解一下，不确定是不是同一个项目。',
      stageLabel: '身份待核',
      ownerActorId: owner,
      deadlineAt: null,
      suggestedNextStep: '保留待人工核实身份与归属，不发起催办',
      whitelisted: false,
      explicitlyExcluded: false,
      doNotContact: false,
      chainComplete: true,
      authorized: true,
      lastValidOutboundAt: hoursAgo(90),
      latestValidInboundReplyAt: null,
      categoryHint: 'uncertain_human_review',
      receivedAt: hoursAgo(10),
    },
    {
      messageId: 'msg_p7_04',
      threadId: 'thr_p7_newsletter_04',
      conversationKey: 'conv_news_digest',
      contactId: 'cnt_news_vendor',
      contactDisplayName: '行业周报合成源',
      senderAlias: 'digest@synth-newsletter.invalid',
      knownContactAliases: ['digest@synth-newsletter.invalid'],
      identityStatus: 'verified',
      subject: '【周刊】2026 企业软件趋势摘要（含退订链接）',
      snippet: '本期包含 12 篇精选文章，点击 unsubscribe 可随时退订。',
      stageLabel: '订阅噪音',
      ownerActorId: owner,
      deadlineAt: null,
      suggestedNextStep: '保持折叠，无需回复',
      whitelisted: false,
      explicitlyExcluded: false,
      doNotContact: false,
      chainComplete: true,
      authorized: true,
      lastValidOutboundAt: null,
      latestValidInboundReplyAt: null,
      categoryHint: 'newsletter_promotion',
      receivedAt: hoursAgo(6),
    },
    {
      messageId: 'msg_p7_05',
      threadId: 'thr_p7_sysnotify_05',
      conversationKey: 'conv_sys_receipt',
      contactId: 'cnt_sys_mailer',
      contactDisplayName: '合成工单自动通知',
      senderAlias: 'noreply@synth-system.invalid',
      knownContactAliases: ['noreply@synth-system.invalid'],
      identityStatus: 'verified',
      subject: '系统自动通知：每日归档快照已完成',
      snippet: '本邮件由合成系统自动发出，请勿直接回复。',
      stageLabel: '系统通知',
      ownerActorId: owner,
      deadlineAt: null,
      suggestedNextStep: '保持折叠，可随时查看折叠原因',
      whitelisted: false,
      explicitlyExcluded: false,
      doNotContact: false,
      chainComplete: true,
      authorized: true,
      lastValidOutboundAt: null,
      latestValidInboundReplyAt: null,
      categoryHint: 'automated_system_notification',
      receivedAt: hoursAgo(4),
    },
    {
      messageId: 'msg_p7_06',
      threadId: 'thr_p7_dnc_primary',
      conversationKey: 'conv_dnc_primary',
      contactId: 'cnt_dnc_restricted',
      contactDisplayName: '禁联测试对象·赵女士（合成）',
      senderAlias: 'zhao.primary@synth-dnc.invalid',
      knownContactAliases: [
        'zhao.primary@synth-dnc.invalid',
        'zhao.alias@synth-dnc.invalid',
      ],
      identityStatus: 'verified',
      subject: '历史沟通线程 A（客户已声明禁联）',
      snippet: '请勿再发送任何跟进或催办通知。',
      stageLabel: '禁联已锁',
      ownerActorId: owner,
      deadlineAt: null,
      suggestedNextStep: '禁联生效，阻断所有线程催办与草稿',
      whitelisted: true, // Intentionally whitelisted to verify DNC overrides whitelist
      explicitlyExcluded: true,
      doNotContact: true,
      chainComplete: true,
      authorized: true,
      lastValidOutboundAt: hoursAgo(200),
      latestValidInboundReplyAt: null,
      categoryHint: 'explicitly_excluded_or_dnc',
      receivedAt: hoursAgo(12),
    },
    {
      messageId: 'msg_p7_07',
      threadId: 'thr_p7_dnc_alias_thread',
      conversationKey: 'conv_dnc_secondary_alias',
      contactId: 'cnt_dnc_restricted',
      contactDisplayName: '禁联测试对象·赵女士别名（合成）',
      senderAlias: 'zhao.alias@synth-dnc.invalid',
      knownContactAliases: [
        'zhao.primary@synth-dnc.invalid',
        'zhao.alias@synth-dnc.invalid',
      ],
      identityStatus: 'verified',
      subject: '切换新线程与别名邮箱的往来记录 B',
      snippet: '此前通过备用别名发来的历史邮件。',
      stageLabel: '禁联跨链已锁',
      ownerActorId: owner,
      deadlineAt: null,
      suggestedNextStep: '同联系人别名换链同样受禁联约束，不可催办',
      whitelisted: true,
      explicitlyExcluded: false,
      doNotContact: false, // Even if local thread flag is false, canonical contact DNC blocks it!
      chainComplete: true,
      authorized: true,
      lastValidOutboundAt: hoursAgo(96),
      latestValidInboundReplyAt: null,
      categoryHint: 'explicitly_excluded_or_dnc',
      receivedAt: hoursAgo(8),
    },
  ];
}

export class SyntheticMailGateService {
  private readonly versionsByTenant = new Map<string, number>();
  private readonly stopGateEpochByTenant = new Map<string, number>();
  private readonly contactsByKey = new Map<string, CanonicalContactRecord>();
  private readonly aliasToContactKey = new Map<string, string>();
  private readonly threadsByKey = new Map<string, TriagedMailThreadRecord>();
  private readonly draftsByKey = new Map<string, SyntheticMailDraftRecord>();
  private readonly exitGateLogByTenant = new Map<string, OutboundExitGateDecision[]>();

  getTenantVersion(tenantId: string): number {
    return this.versionsByTenant.get(tenantId) ?? 1;
  }

  getStopGateEpoch(tenantId: string): number {
    return this.stopGateEpochByTenant.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.versionsByTenant.set(tenantId, next);
    return next;
  }

  private bumpStopGateEpoch(tenantId: string): number {
    const next = this.getStopGateEpoch(tenantId) + 1;
    this.stopGateEpochByTenant.set(tenantId, next);
    return next;
  }

  private contactKey(tenantId: string, contactId: string): string {
    return `${tenantId}::${contactId}`;
  }

  private aliasKey(tenantId: string, alias: string): string {
    return `${tenantId}::${normalizeAlias(alias)}`;
  }

  private threadKey(tenantId: string, threadId: string): string {
    return `${tenantId}::${threadId}`;
  }

  private draftKey(tenantId: string, draftId: string): string {
    return `${tenantId}::${draftId}`;
  }

  private upsertCanonicalContact(params: {
    tenantId: string;
    contactId: string;
    displayName: string;
    primaryMailboxAlias: string;
    aliases: string[];
    threadId: string;
    doNotContact?: boolean;
    doNotContactReason?: string;
    nowIso: string;
  }): CanonicalContactRecord {
    const normalizedAliases = Array.from(
      new Set([
        normalizeAlias(params.primaryMailboxAlias),
        ...params.aliases.map(normalizeAlias),
      ]),
    );

    // Check if any alias already points to an existing canonical contact (cross-alias unification)
    let existingKey: string | undefined;
    for (const a of normalizedAliases) {
      const mapped = this.aliasToContactKey.get(this.aliasKey(params.tenantId, a));
      if (mapped) {
        existingKey = mapped;
        break;
      }
    }

    const key = existingKey ?? this.contactKey(params.tenantId, params.contactId);
    const existing = this.contactsByKey.get(key);
    const nextDnc = Boolean(existing?.doNotContact || params.doNotContact);
    const stopGateEpoch =
      params.doNotContact && !existing?.doNotContact
        ? this.bumpStopGateEpoch(params.tenantId)
        : existing?.stopGateEpoch ?? this.getStopGateEpoch(params.tenantId);

    const record: CanonicalContactRecord = {
      tenantId: params.tenantId,
      contactId: existing?.contactId ?? params.contactId,
      displayName: existing?.displayName ?? params.displayName,
      primaryMailboxAlias:
        existing?.primaryMailboxAlias ?? normalizeAlias(params.primaryMailboxAlias),
      verifiedAliases: Array.from(
        new Set([...(existing?.verifiedAliases ?? []), ...normalizedAliases]),
      ),
      aliasThreadIds: Array.from(
        new Set([...(existing?.aliasThreadIds ?? []), params.threadId]),
      ),
      doNotContact: nextDnc,
      doNotContactReason: nextDnc
        ? existing?.doNotContactReason ??
          params.doNotContactReason ??
          '联系人已列入禁联名单（跨线程与别名立即生效）'
        : null,
      doNotContactAt: nextDnc
        ? existing?.doNotContactAt ?? params.nowIso
        : null,
      stopGateEpoch,
    };

    this.contactsByKey.set(key, record);
    for (const alias of record.verifiedAliases) {
      this.aliasToContactKey.set(this.aliasKey(params.tenantId, alias), key);
    }
    return record;
  }

  resolveContactByIdOrAlias(
    tenantId: string,
    contactIdOrAlias: string,
  ): CanonicalContactRecord | null {
    const direct = this.contactsByKey.get(
      this.contactKey(tenantId, contactIdOrAlias),
    );
    if (direct) return direct;
    const mappedKey = this.aliasToContactKey.get(
      this.aliasKey(tenantId, contactIdOrAlias),
    );
    if (!mappedKey) return null;
    return this.contactsByKey.get(mappedKey) ?? null;
  }

  private buildContractThread(params: {
    threadId: string;
    tenantId: string;
    projectId: string;
    contact: CanonicalContactRecord;
    overdueTier: SyntheticMailOverdueTier;
    hoursSinceLastResponse: number;
    stopFollowUpTriggered: boolean;
    stopReason: string | null;
    nextFollowUpAllowed: boolean;
    updatedAt: string;
  }): SyntheticMailThread {
    return SyntheticMailThreadSchema.parse({
      threadId: params.threadId,
      tenantId: params.tenantId,
      projectId: params.projectId,
      syntheticOnly: true,
      externalSendBlocked: true,
      primaryMailboxAlias: params.contact.primaryMailboxAlias,
      aliasThreadIds:
        params.contact.aliasThreadIds.length > 0
          ? params.contact.aliasThreadIds
          : [params.threadId],
      overdueTier: params.overdueTier,
      hoursSinceLastResponse: Math.max(0, Math.round(params.hoursSinceLastResponse)),
      stopFollowUpTriggered: params.stopFollowUpTriggered,
      stopReason: params.stopFollowUpTriggered
        ? params.stopReason ?? '已触发止跟闸门'
        : null,
      nextFollowUpAllowed: params.stopFollowUpTriggered
        ? false
        : params.nextFollowUpAllowed,
      updatedAt: params.updatedAt,
    });
  }

  private computeOverdueMetrics(params: {
    lastValidOutboundAt: string | null;
    latestValidInboundReplyAt: string | null;
    evaluatedAt: string;
  }): {
    repliedAfterOutbound: boolean;
    hoursSinceLastResponse: number;
    overdueTier: SyntheticMailOverdueTier;
  } {
    if (!params.lastValidOutboundAt) {
      return {
        repliedAfterOutbound: false,
        hoursSinceLastResponse: 0,
        overdueTier: 'on_time',
      };
    }
    const outboundMs = Date.parse(params.lastValidOutboundAt);
    const evalMs = Date.parse(params.evaluatedAt);
    if (Number.isNaN(outboundMs) || Number.isNaN(evalMs)) {
      return {
        repliedAfterOutbound: false,
        hoursSinceLastResponse: 0,
        overdueTier: 'on_time',
      };
    }
    if (params.latestValidInboundReplyAt) {
      const replyMs = Date.parse(params.latestValidInboundReplyAt);
      if (!Number.isNaN(replyMs) && replyMs >= outboundMs) {
        return {
          repliedAfterOutbound: true,
          hoursSinceLastResponse: 0,
          overdueTier: 'on_time',
        };
      }
    }
    const hours = Math.max(0, (evalMs - outboundMs) / 3600_000);
    const overdueTier: SyntheticMailOverdueTier =
      hours >= 168 ? 'overdue_7d' : hours >= 72 ? 'overdue_72h' : 'on_time';
    return {
      repliedAfterOutbound: false,
      hoursSinceLastResponse: hours,
      overdueTier,
    };
  }

  private syncContactStopAcrossAllAliasThreads(
    tenantId: string,
    contact: CanonicalContactRecord,
    stopReason: string,
    draftTargetStatus: 'stale_reply_received' | 'blocked_do_not_contact',
    nowIso: string,
  ): { affectedThreadIds: string[]; affectedDraftIds: string[] } {
    const affectedThreadIds: string[] = [];
    const affectedDraftIds: string[] = [];

    for (const tid of contact.aliasThreadIds) {
      const t = this.threadsByKey.get(this.threadKey(tenantId, tid));
      if (!t) continue;
      t.followUpDraftAllowed = false;
      if (contact.doNotContact) {
        t.category = 'explicitly_excluded_or_dnc';
        t.folded = true;
        t.foldedReason = contact.doNotContactReason ?? stopReason;
      }
      t.updatedAt = nowIso;
      t.contractThread = this.buildContractThread({
        threadId: t.threadId,
        tenantId: t.tenantId,
        projectId: t.projectId,
        contact,
        overdueTier: t.contractThread.overdueTier,
        hoursSinceLastResponse: t.contractThread.hoursSinceLastResponse,
        stopFollowUpTriggered: true,
        stopReason,
        nextFollowUpAllowed: false,
        updatedAt: nowIso,
      });
      affectedThreadIds.push(t.threadId);
    }

    for (const draft of this.draftsByKey.values()) {
      if (draft.tenantId !== tenantId) continue;
      const matchesContact =
        draft.contactId === contact.contactId ||
        contact.aliasThreadIds.includes(draft.threadId) ||
        contact.verifiedAliases.includes(normalizeAlias(draft.recipientAlias));
      if (!matchesContact) continue;
      if (
        draft.status !== 'abandoned' &&
        draft.status !== 'invalidated_source_changed'
      ) {
        draft.status = draftTargetStatus;
        draft.approvedDraftVersion = null;
        draft.reviewDecisionNote = stopReason;
        draft.updatedAt = nowIso;
        affectedDraftIds.push(draft.draftId);
      }
    }

    return { affectedThreadIds, affectedDraftIds };
  }

  /**
   * US-146: 5-category noise triage on synthetic mail fixtures.
   * Merges messages by threadId, selects priority threads with reasons & next steps,
   * folds noise with recoverable reasons, and propagates DNC across aliases/threads.
   */
  triageSyntheticInbox(params: {
    tenantId: string;
    projectId: string;
    syntheticOnly: boolean;
    externalSendBlocked?: boolean;
    messages: SyntheticMailMessageInput[];
    triagedAt?: string;
  }): { result: MailTriageResult; version: number } {
    TenantIdSchema.parse(params.tenantId);
    ProjectIdSchema.parse(params.projectId);

    if (!params.syntheticOnly) {
      throw new SyntheticMailDomainError(
        'SYNTHETIC_ONLY_REQUIRED',
        'P7 mail triage strictly forbids non-synthetic mailbox inputs (syntheticOnly=true required)',
        422,
      );
    }
    if (params.externalSendBlocked === false) {
      throw new SyntheticMailDomainError(
        'EXTERNAL_SEND_HARD_FORBIDDEN',
        'P7 hard exit gate forbids externalSendBlocked=false (ZERO external sends allowed)',
        422,
      );
    }

    const nowIso = params.triagedAt ?? new Date().toISOString();
    const parsedMessages = params.messages.map((m) =>
      SyntheticMailMessageInputSchema.parse(m),
    );

    // Pass 1: register all canonical contacts & alias relationships (so DNC on ANY thread binds ALL aliases)
    for (const msg of parsedMessages) {
      this.upsertCanonicalContact({
        tenantId: params.tenantId,
        contactId: msg.contactId,
        displayName: msg.contactDisplayName,
        primaryMailboxAlias: msg.senderAlias,
        aliases: msg.knownContactAliases,
        threadId: msg.threadId,
        doNotContact: msg.doNotContact,
        nowIso,
      });
    }

    // Pass 2: group messages by threadId
    const byThread = new Map<string, SyntheticMailMessageInput[]>();
    for (const msg of parsedMessages) {
      const list = byThread.get(msg.threadId) ?? [];
      list.push(msg);
      byThread.set(msg.threadId, list);
    }

    const triagedThreads: TriagedMailThreadRecord[] = [];
    for (const [threadId, msgs] of byThread.entries()) {
      const sorted = [...msgs].sort(
        (a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt),
      );
      const latest = sorted[0]!;
      const contact = this.resolveContactByIdOrAlias(
        params.tenantId,
        latest.contactId,
      )!;
      const effectiveDnc =
        contact.doNotContact || msgs.some((m) => m.doNotContact);
      const effectiveExcluded =
        effectiveDnc || msgs.some((m) => m.explicitlyExcluded);

      const effectiveInput: SyntheticMailMessageInput = {
        ...latest,
        doNotContact: effectiveDnc,
        explicitlyExcluded: effectiveExcluded,
      };
      const classification = classifySyntheticMessage(effectiveInput);

      const latestOutbound =
        msgs
          .map((m) => m.lastValidOutboundAt)
          .filter((x): x is string => Boolean(x))
          .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
      const latestInbound =
        msgs
          .map((m) => m.latestValidInboundReplyAt)
          .filter((x): x is string => Boolean(x))
          .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;

      const metrics = this.computeOverdueMetrics({
        lastValidOutboundAt: latestOutbound,
        latestValidInboundReplyAt: latestInbound,
        evaluatedAt: nowIso,
      });

      const stopTriggered =
        effectiveDnc || effectiveExcluded || metrics.repliedAfterOutbound;
      const stopReason = effectiveDnc
        ? contact.doNotContactReason ?? '联系人禁联（跨线程与别名阻断）'
        : effectiveExcluded
          ? '明确排除对象，禁止跟进草稿'
          : metrics.repliedAfterOutbound
            ? '已收到有效回复，停止催办'
            : null;

      const followUpDraftAllowed =
        !stopTriggered &&
        classification.category === 'priority_action_required' &&
        latest.identityStatus === 'verified' &&
        latest.authorized &&
        latest.chainComplete;

      const contractThread = this.buildContractThread({
        threadId,
        tenantId: params.tenantId,
        projectId: params.projectId,
        contact,
        overdueTier: metrics.overdueTier,
        hoursSinceLastResponse: metrics.hoursSinceLastResponse,
        stopFollowUpTriggered: stopTriggered,
        stopReason,
        nextFollowUpAllowed: followUpDraftAllowed,
        updatedAt: nowIso,
      });

      const record: TriagedMailThreadRecord = {
        threadId,
        tenantId: params.tenantId,
        projectId: params.projectId,
        conversationKey: latest.conversationKey,
        contactId: contact.contactId,
        contactDisplayName: latest.contactDisplayName,
        primaryMailboxAlias: contact.primaryMailboxAlias,
        senderAlias: normalizeAlias(latest.senderAlias),
        identityStatus: latest.identityStatus,
        subject: latest.subject,
        stageLabel: latest.stageLabel,
        ownerActorId: latest.ownerActorId,
        mergedMessageIds: sorted.map((m) => m.messageId),
        category: classification.category,
        isPrioritySelected:
          classification.category === 'priority_action_required',
        folded: classification.folded,
        foldedReason: classification.foldedReason,
        recoverable: true,
        triageReason: classification.triageReason,
        deadlineAt: latest.deadlineAt,
        nextStep: effectiveDnc
          ? '禁联已阻断：不生成催办或外发草稿'
          : latest.suggestedNextStep,
        whitelisted: latest.whitelisted,
        explicitlyExcluded: effectiveExcluded,
        chainComplete: latest.chainComplete,
        authorized: latest.authorized,
        lastValidOutboundAt: latestOutbound,
        latestValidInboundReplyAt: latestInbound,
        deferredUntilAt: null,
        followUpDraftAllowed,
        manualOutcomeNote: null,
        contractThread,
        syntheticOnly: true,
        externalSendBlocked: true,
        workbenchViewOnly: true,
        mailboxDirectOps: 0,
        updatedAt: nowIso,
      };

      this.threadsByKey.set(this.threadKey(params.tenantId, threadId), record);
      triagedThreads.push(structuredClone(record));
    }

    // Ensure any contact newly marked DNC propagates to previously stored alias threads as well
    for (const contact of this.contactsByKey.values()) {
      if (contact.tenantId === params.tenantId && contact.doNotContact) {
        this.syncContactStopAcrossAllAliasThreads(
          params.tenantId,
          contact,
          contact.doNotContactReason ?? '联系人禁联（跨线程与别名生效）',
          'blocked_do_not_contact',
          nowIso,
        );
      }
    }

    const version = this.bumpTenantVersion(params.tenantId);
    const result: MailTriageResult = {
      tenantId: params.tenantId,
      projectId: params.projectId,
      totalThreads: triagedThreads.length,
      prioritySelectedCount: triagedThreads.filter((t) => t.isPrioritySelected)
        .length,
      uncertainCount: triagedThreads.filter(
        (t) => t.category === 'uncertain_human_review',
      ).length,
      foldedNoiseCount: triagedThreads.filter(
        (t) =>
          t.category === 'newsletter_promotion' ||
          t.category === 'automated_system_notification',
      ).length,
      excludedOrDncCount: triagedThreads.filter(
        (t) => t.category === 'explicitly_excluded_or_dnc',
      ).length,
      threads: triagedThreads,
      workbenchViewOnly: true,
      mailboxDirectOps: 0,
      externalSendBlocked: true,
      externalEmailsSent: 0,
      triagedAt: nowIso,
    };

    return { result, version };
  }

  /**
   * US-146: Human correction of a thread's triage classification or restoring a folded thread.
   * CRITICAL: If the canonical contact is do-not-contact (`禁联`) or explicitly excluded,
   * restoring/reclassifying NEVER enables follow-up drafts or reminders!
   */
  correctThreadClassification(params: {
    tenantId: string;
    threadId: string;
    targetCategory: SyntheticMailTriageCategory;
    restoreFromFold?: boolean;
    reasonNote: string;
    actorId: string;
    nowIso?: string;
  }): { thread: TriagedMailThreadRecord; blockedByDnc: boolean; version: number } {
    const thread = this.threadsByKey.get(
      this.threadKey(params.tenantId, params.threadId),
    );
    if (!thread) {
      throw new SyntheticMailDomainError(
        'THREAD_NOT_FOUND',
        `Synthetic mail thread not found: ${params.threadId}`,
        404,
      );
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const contact = this.resolveContactByIdOrAlias(
      params.tenantId,
      thread.contactId,
    )!;

    // Even if user attempts to restore a collapsed thread of a DNC/excluded contact,
    // follow-up generation stays HARD BLOCKED (`0` reminders/drafts).
    const isRestricted = contact.doNotContact || thread.explicitlyExcluded;
    if (isRestricted && params.targetCategory !== 'explicitly_excluded_or_dnc') {
      thread.folded = !params.restoreFromFold;
      thread.followUpDraftAllowed = false;
      thread.isPrioritySelected = false;
      thread.category = 'explicitly_excluded_or_dnc';
      thread.triageReason = `人工恢复查看（${params.reasonNote}），但联系人禁联/明确排除红线仍生效，严禁生成催办或草稿`;
      thread.updatedAt = nowIso;
      thread.contractThread = this.buildContractThread({
        threadId: thread.threadId,
        tenantId: thread.tenantId,
        projectId: thread.projectId,
        contact,
        overdueTier: thread.contractThread.overdueTier,
        hoursSinceLastResponse: thread.contractThread.hoursSinceLastResponse,
        stopFollowUpTriggered: true,
        stopReason:
          contact.doNotContactReason ??
          '联系人禁联或明确排除：恢复折叠后仍阻断催办',
        nextFollowUpAllowed: false,
        updatedAt: nowIso,
      });
      const version = this.bumpTenantVersion(params.tenantId);
      return { thread: structuredClone(thread), blockedByDnc: true, version };
    }

    thread.category = params.targetCategory;
    thread.isPrioritySelected =
      params.targetCategory === 'priority_action_required';
    thread.folded =
      params.restoreFromFold === true
        ? false
        : params.targetCategory === 'newsletter_promotion' ||
          params.targetCategory === 'automated_system_notification' ||
          params.targetCategory === 'explicitly_excluded_or_dnc';
    if (params.targetCategory === 'explicitly_excluded_or_dnc') {
      thread.explicitlyExcluded = true;
      thread.followUpDraftAllowed = false;
    } else {
      thread.followUpDraftAllowed =
        params.targetCategory === 'priority_action_required' &&
        !thread.contractThread.stopFollowUpTriggered &&
        thread.identityStatus === 'verified' &&
        thread.authorized &&
        thread.chainComplete;
    }
    thread.triageReason = `人工纠偏(${params.actorId})：${params.reasonNote}`;
    thread.updatedAt = nowIso;
    thread.contractThread = this.buildContractThread({
      threadId: thread.threadId,
      tenantId: thread.tenantId,
      projectId: thread.projectId,
      contact,
      overdueTier: thread.contractThread.overdueTier,
      hoursSinceLastResponse: thread.contractThread.hoursSinceLastResponse,
      stopFollowUpTriggered:
        thread.explicitlyExcluded || thread.contractThread.stopFollowUpTriggered,
      stopReason: thread.explicitlyExcluded
        ? '人工标记为明确排除对象'
        : thread.contractThread.stopReason,
      nextFollowUpAllowed: thread.followUpDraftAllowed,
      updatedAt: nowIso,
    });

    const version = this.bumpTenantVersion(params.tenantId);
    return { thread: structuredClone(thread), blockedByDnc: false, version };
  }

  /**
   * US-147: Create an evidence-backed internal reply draft for review (0 external sends).
   */
  createEvidenceBackedDraft(params: {
    tenantId: string;
    projectId: string;
    threadId: string;
    recipientAlias: string;
    subject: string;
    bodyText: string;
    nextOwnerActorId: string;
    evidenceItems: DraftEvidenceItem[];
    pendingFacts?: string[];
    syntheticOnly: boolean;
    externalSendBlocked?: boolean;
    createdAt?: string;
  }): { draft: SyntheticMailDraftRecord; version: number } {
    if (!params.syntheticOnly) {
      throw new SyntheticMailDomainError(
        'SYNTHETIC_ONLY_REQUIRED',
        'Draft creation requires syntheticOnly=true',
        422,
      );
    }
    if (params.externalSendBlocked === false) {
      throw new SyntheticMailDomainError(
        'EXTERNAL_SEND_HARD_FORBIDDEN',
        'P7 forbids externalSendBlocked=false',
        422,
      );
    }

    const thread = this.threadsByKey.get(
      this.threadKey(params.tenantId, params.threadId),
    );
    if (!thread) {
      throw new SyntheticMailDomainError(
        'THREAD_NOT_FOUND',
        `Synthetic mail thread not found: ${params.threadId}`,
        404,
      );
    }

    const contact =
      this.resolveContactByIdOrAlias(params.tenantId, params.recipientAlias) ??
      this.resolveContactByIdOrAlias(params.tenantId, thread.contactId);

    if (
      contact?.doNotContact ||
      thread.explicitlyExcluded ||
      thread.contractThread.stopFollowUpTriggered
    ) {
      throw new SyntheticMailDomainError(
        'FOLLOWUP_BLOCKED_BY_STOP_GATE',
        '联系人已禁联、明确排除或已触发止跟闸门，禁止生成跟进草稿',
        409,
      );
    }

    const parsedEvidence = params.evidenceItems.map((e) =>
      DraftEvidenceItemSchema.parse(e),
    );
    if (parsedEvidence.length === 0) {
      throw new SyntheticMailDomainError(
        'MISSING_DRAFT_EVIDENCE',
        '审阅回复草稿必须绑定至少一条可核依据 (US-147)',
        422,
      );
    }

    const nowIso = params.createdAt ?? new Date().toISOString();
    const draftId = `draft_p7_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const draftDigestSha256 = sha256Hex(
      JSON.stringify({
        threadId: params.threadId,
        recipientAlias: normalizeAlias(params.recipientAlias),
        subject: params.subject,
        bodyText: params.bodyText,
        evidenceDigests: parsedEvidence.map((e) => e.digestSha256),
      }),
    );

    const draft: SyntheticMailDraftRecord = {
      draftId,
      tenantId: params.tenantId,
      projectId: params.projectId,
      threadId: params.threadId,
      contactId: contact?.contactId ?? thread.contactId,
      recipientAlias: normalizeAlias(params.recipientAlias),
      draftVersion: 1,
      draftDigestSha256,
      subject: params.subject,
      bodyText: params.bodyText,
      nextOwnerActorId: params.nextOwnerActorId,
      evidenceItems: parsedEvidence,
      invalidatedEvidenceIds: [],
      pendingFacts: params.pendingFacts ?? [],
      lockScreenPreview: buildLockScreenPreview(params.threadId),
      status: 'pending_review',
      approvedDraftVersion: null,
      approvedByActorId: null,
      approvedAt: null,
      reviewDecisionNote: null,
      stopGateEpochAtCreation: this.getStopGateEpoch(params.tenantId),
      syntheticOnly: true,
      externalSendBlocked: true,
      externalEmailsSent: 0,
      externalForwardsCount: 0,
      externalMailboxWrites: 0,
      calendarInvitesSent: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.draftsByKey.set(this.draftKey(params.tenantId, draftId), draft);
    const version = this.bumpTenantVersion(params.tenantId);
    return { draft: structuredClone(draft), version };
  }

  /**
   * US-147: Review draft (return_for_revision / hold_draft / abandon_draft / approve_internal_copy).
   * Approving copy ONLY records that exact version; ZERO external sends or mailbox writes!
   */
  reviewDraft(params: {
    tenantId: string;
    draftId: string;
    decision:
      | 'approve_internal_copy'
      | 'return_for_revision'
      | 'hold_draft'
      | 'abandon_draft';
    expectedDraftVersion: number;
    reviewerActorId: string;
    note?: string;
    sessionRevoked?: boolean;
    attemptExternalSend?: boolean;
    writeExternalMailboxDraft?: boolean;
    sendCalendarInvite?: boolean;
    reviewedAt?: string;
  }): { draft: SyntheticMailDraftRecord; version: number } {
    if (params.sessionRevoked) {
      throw new SyntheticMailDomainError(
        'SESSION_REVOKED_PREVIEW_DENIED',
        '失权会话禁止预览或审阅草稿 (US-149)',
        401,
      );
    }

    if (
      params.attemptExternalSend ||
      params.writeExternalMailboxDraft ||
      params.sendCalendarInvite
    ) {
      throw new SyntheticMailDomainError(
        'EXTERNAL_SEND_HARD_FORBIDDEN',
        'P7 硬闸门：严禁真实外发、转发、写入外部邮箱草稿或发送外部日历邀请（0 次外发）',
        403,
      );
    }

    const draft = this.draftsByKey.get(
      this.draftKey(params.tenantId, params.draftId),
    );
    if (!draft) {
      throw new SyntheticMailDomainError(
        'DRAFT_NOT_FOUND',
        `Synthetic mail draft not found: ${params.draftId}`,
        404,
      );
    }

    if (draft.draftVersion !== params.expectedDraftVersion) {
      throw new SyntheticMailDomainError(
        'DRAFT_VERSION_MISMATCH',
        `Expected draftVersion=${draft.draftVersion}, got ${params.expectedDraftVersion}`,
        412,
      );
    }

    const contact =
      this.resolveContactByIdOrAlias(params.tenantId, draft.recipientAlias) ??
      this.resolveContactByIdOrAlias(params.tenantId, draft.contactId);

    if (
      params.decision === 'approve_internal_copy' &&
      (draft.status === 'invalidated_source_changed' ||
        draft.status === 'stale_reply_received' ||
        draft.status === 'blocked_do_not_contact' ||
        draft.status === 'blocked_unauthorized' ||
        contact?.doNotContact)
    ) {
      throw new SyntheticMailDomainError(
        'DRAFT_INVALIDATED_OR_BLOCKED',
        `草稿状态为 ${contact?.doNotContact ? 'blocked_do_not_contact' : draft.status}，禁止批准（0 次外发）`,
        409,
      );
    }

    const nowIso = params.reviewedAt ?? new Date().toISOString();
    switch (params.decision) {
      case 'approve_internal_copy':
        draft.status = 'approved_internal_only';
        draft.approvedDraftVersion = draft.draftVersion;
        draft.approvedByActorId = params.reviewerActorId;
        draft.approvedAt = nowIso;
        draft.reviewDecisionNote =
          params.note ?? `已仅对内部文案版本 v${draft.draftVersion} 批准存档（0 外发）`;
        break;
      case 'return_for_revision':
        draft.status = 'returned_for_revision';
        draft.approvedDraftVersion = null;
        draft.reviewDecisionNote = params.note ?? '已退回修改';
        break;
      case 'hold_draft':
        draft.status = 'held';
        draft.reviewDecisionNote = params.note ?? '已暂留草稿待后续确认';
        break;
      case 'abandon_draft':
        draft.status = 'abandoned';
        draft.approvedDraftVersion = null;
        draft.reviewDecisionNote = params.note ?? '已放弃该草稿';
        break;
    }

    draft.updatedAt = nowIso;
    const version = this.bumpTenantVersion(params.tenantId);
    return { draft: structuredClone(draft), version };
  }

  /**
   * US-147: Changing draft recipient or alias MUST re-verify do-not-contact (`禁联`) and authorization.
   */
  updateDraftRecipient(params: {
    tenantId: string;
    draftId: string;
    newRecipientAlias: string;
    recipientAuthorized: boolean;
    updatedAt?: string;
  }): { draft: SyntheticMailDraftRecord; blockedByDncOrAuth: boolean; version: number } {
    const draft = this.draftsByKey.get(
      this.draftKey(params.tenantId, params.draftId),
    );
    if (!draft) {
      throw new SyntheticMailDomainError(
        'DRAFT_NOT_FOUND',
        `Synthetic mail draft not found: ${params.draftId}`,
        404,
      );
    }

    const nowIso = params.updatedAt ?? new Date().toISOString();
    const normalized = normalizeAlias(params.newRecipientAlias);
    const resolvedContact = this.resolveContactByIdOrAlias(
      params.tenantId,
      normalized,
    );

    draft.recipientAlias = normalized;
    draft.draftVersion += 1;
    draft.approvedDraftVersion = null; // Recipient change always invalidates prior approval
    draft.approvedByActorId = null;
    draft.approvedAt = null;
    draft.updatedAt = nowIso;

    if (resolvedContact?.doNotContact) {
      draft.contactId = resolvedContact.contactId;
      draft.status = 'blocked_do_not_contact';
      draft.reviewDecisionNote =
        '变更收件人/别名后重验命中禁联名单，原批准作废且阻断后续流转';
      const version = this.bumpTenantVersion(params.tenantId);
      return { draft: structuredClone(draft), blockedByDncOrAuth: true, version };
    }

    if (!params.recipientAuthorized) {
      draft.status = 'blocked_unauthorized';
      draft.reviewDecisionNote = '新收件人缺少授权许可，已阻断草稿';
      const version = this.bumpTenantVersion(params.tenantId);
      return { draft: structuredClone(draft), blockedByDncOrAuth: true, version };
    }

    if (resolvedContact) {
      draft.contactId = resolvedContact.contactId;
    }
    draft.status = 'pending_review';
    draft.reviewDecisionNote = '收件人变更并通过禁联与许可重验，需重新审阅新版本草稿';
    const version = this.bumpTenantVersion(params.tenantId);
    return { draft: structuredClone(draft), blockedByDncOrAuth: false, version };
  }

  /**
   * US-147: Invalidating a referenced evidence source immediately invalidates all dependent drafts
   * with ZERO external sends, forwards, mailbox writes, or calendar invites.
   */
  invalidateDraftSource(params: {
    tenantId: string;
    evidenceId: string;
    reason: string;
    invalidatedAt?: string;
  }): {
    invalidatedDraftIds: string[];
    externalEmailsSent: 0;
    externalForwardsCount: 0;
    externalMailboxWrites: 0;
    calendarInvitesSent: 0;
    version: number;
  } {
    const nowIso = params.invalidatedAt ?? new Date().toISOString();
    const invalidatedDraftIds: string[] = [];

    for (const draft of this.draftsByKey.values()) {
      if (draft.tenantId !== params.tenantId) continue;
      const usesEvidence = draft.evidenceItems.some(
        (e) => e.evidenceId === params.evidenceId,
      );
      if (!usesEvidence) continue;

      draft.status = 'invalidated_source_changed';
      draft.approvedDraftVersion = null;
      draft.invalidatedEvidenceIds = Array.from(
        new Set([...draft.invalidatedEvidenceIds, params.evidenceId]),
      );
      draft.reviewDecisionNote = `来源依据 ${params.evidenceId} 失效：${params.reason}（原稿立即失效，0 外发/转发/写邮箱/日历邀请）`;
      draft.updatedAt = nowIso;
      invalidatedDraftIds.push(draft.draftId);
    }

    const version = this.bumpTenantVersion(params.tenantId);
    return {
      invalidatedDraftIds,
      externalEmailsSent: 0,
      externalForwardsCount: 0,
      externalMailboxWrites: 0,
      calendarInvitesSent: 0,
      version,
    };
  }

  /**
   * US-148: Overdue no-reply detection (72h & 7d).
   * - Calculates strictly from `lastValidOutboundAt` & `latestValidInboundReplyAt`.
   * - Incomplete chain / missing timestamp / unauthorized -> skipped (0 follow-ups).
   * - DNC overrides whitelist & overdue across all alias threads.
   * - Unverified/ambiguous identity -> pending verification (0 follow-ups).
   * - Independent contacts remain unaffected.
   */
  evaluateOverdueNoReplies(params: {
    tenantId: string;
    projectId: string;
    evaluatedAt: string;
    actionMode?: 'remind_only' | 'create_internal_draft';
    syntheticOnly: boolean;
    externalSendBlocked?: boolean;
  }): { report: OverdueEvaluationReport; version: number } {
    if (!params.syntheticOnly) {
      throw new SyntheticMailDomainError(
        'SYNTHETIC_ONLY_REQUIRED',
        'Overdue evaluation requires syntheticOnly=true',
        422,
      );
    }
    if (params.externalSendBlocked === false) {
      throw new SyntheticMailDomainError(
        'EXTERNAL_SEND_HARD_FORBIDDEN',
        'Overdue evaluation forbids externalSendBlocked=false',
        422,
      );
    }

    IsoTimestampSchema.parse(params.evaluatedAt);
    const items: OverdueEvaluationItem[] = [];
    const seenThreads = new Set<string>();
    const mode = params.actionMode ?? 'remind_only';

    for (const thread of this.threadsByKey.values()) {
      if (
        thread.tenantId !== params.tenantId ||
        thread.projectId !== params.projectId
      ) {
        continue;
      }
      if (seenThreads.has(thread.threadId)) continue;
      seenThreads.add(thread.threadId);

      const contact = this.resolveContactByIdOrAlias(
        params.tenantId,
        thread.contactId,
      )!;
      const metrics = this.computeOverdueMetrics({
        lastValidOutboundAt: thread.lastValidOutboundAt,
        latestValidInboundReplyAt: thread.latestValidInboundReplyAt,
        evaluatedAt: params.evaluatedAt,
      });

      // Rule 1: DNC overrides whitelist and overdue across ALL alias threads!
      if (contact.doNotContact || thread.explicitlyExcluded) {
        thread.contractThread = this.buildContractThread({
          threadId: thread.threadId,
          tenantId: thread.tenantId,
          projectId: thread.projectId,
          contact,
          overdueTier: metrics.overdueTier,
          hoursSinceLastResponse: metrics.hoursSinceLastResponse,
          stopFollowUpTriggered: true,
          stopReason:
            contact.doNotContactReason ??
            '禁联优先于白名单与到期，跨线程阻断催办',
          nextFollowUpAllowed: false,
          updatedAt: params.evaluatedAt,
        });
        items.push({
          threadId: thread.threadId,
          contactId: contact.contactId,
          contactDisplayName: thread.contactDisplayName,
          primaryMailboxAlias: contact.primaryMailboxAlias,
          stageLabel: thread.stageLabel,
          ownerActorId: thread.ownerActorId,
          overdueTier: metrics.overdueTier,
          hoursSinceLastResponse: Math.round(metrics.hoursSinceLastResponse),
          disposition: 'blocked_do_not_contact',
          reason: '禁联优先于白名单和超期，已跨所有别名线程阻断催办',
          actionMode: 'none',
          createdDraftId: null,
          remindersGenerated: 0,
          contractThread: thread.contractThread,
          externalSendBlocked: true,
          externalEmailsSent: 0,
        });
        continue;
      }

      // Rule 2: Incomplete chain, unclear outbound timestamp, or unauthorized -> skip (0 follow-ups)
      if (!thread.chainComplete || !thread.lastValidOutboundAt || !thread.authorized) {
        items.push({
          threadId: thread.threadId,
          contactId: contact.contactId,
          contactDisplayName: thread.contactDisplayName,
          primaryMailboxAlias: contact.primaryMailboxAlias,
          stageLabel: thread.stageLabel,
          ownerActorId: thread.ownerActorId,
          overdueTier: 'on_time',
          hoursSinceLastResponse: 0,
          disposition: 'skipped_incomplete_or_unauthorized',
          reason: !thread.authorized
            ? '未授权项目/邮箱范围，不催办'
            : !thread.chainComplete
              ? '邮件链路不全，不催办'
              : '缺少最后一次有效外发时间，不催办',
          actionMode: 'none',
          createdDraftId: null,
          remindersGenerated: 0,
          contractThread: thread.contractThread,
          externalSendBlocked: true,
          externalEmailsSent: 0,
        });
        continue;
      }

      // Rule 3: Unverified / ambiguous contact identity -> pending verification (0 follow-ups)
      if (thread.identityStatus !== 'verified') {
        items.push({
          threadId: thread.threadId,
          contactId: contact.contactId,
          contactDisplayName: thread.contactDisplayName,
          primaryMailboxAlias: contact.primaryMailboxAlias,
          stageLabel: thread.stageLabel,
          ownerActorId: thread.ownerActorId,
          overdueTier: metrics.overdueTier,
          hoursSinceLastResponse: Math.round(metrics.hoursSinceLastResponse),
          disposition: 'pending_identity_verification',
          reason: '联系人身份未核清，保持待核，不催办',
          actionMode: 'none',
          createdDraftId: null,
          remindersGenerated: 0,
          contractThread: thread.contractThread,
          externalSendBlocked: true,
          externalEmailsSent: 0,
        });
        continue;
      }

      // Rule 4: Already replied after last valid outbound -> stop follow-up
      if (
        metrics.repliedAfterOutbound ||
        thread.contractThread.stopFollowUpTriggered
      ) {
        items.push({
          threadId: thread.threadId,
          contactId: contact.contactId,
          contactDisplayName: thread.contactDisplayName,
          primaryMailboxAlias: contact.primaryMailboxAlias,
          stageLabel: thread.stageLabel,
          ownerActorId: thread.ownerActorId,
          overdueTier: 'on_time',
          hoursSinceLastResponse: 0,
          disposition: 'replied_no_followup',
          reason: thread.contractThread.stopReason ?? '已收到最新有效回复，停止催办',
          actionMode: 'none',
          createdDraftId: null,
          remindersGenerated: 0,
          contractThread: thread.contractThread,
          externalSendBlocked: true,
          externalEmailsSent: 0,
        });
        continue;
      }

      // Rule 5: Deferred until a future date -> skip until then
      if (
        thread.deferredUntilAt &&
        Date.parse(params.evaluatedAt) < Date.parse(thread.deferredUntilAt)
      ) {
        items.push({
          threadId: thread.threadId,
          contactId: contact.contactId,
          contactDisplayName: thread.contactDisplayName,
          primaryMailboxAlias: contact.primaryMailboxAlias,
          stageLabel: thread.stageLabel,
          ownerActorId: thread.ownerActorId,
          overdueTier: metrics.overdueTier,
          hoursSinceLastResponse: Math.round(metrics.hoursSinceLastResponse),
          disposition: 'on_time',
          reason: `已延期至 ${thread.deferredUntilAt} 重查，当前不催办`,
          actionMode: 'none',
          createdDraftId: null,
          remindersGenerated: 0,
          contractThread: thread.contractThread,
          externalSendBlocked: true,
          externalEmailsSent: 0,
        });
        continue;
      }

      // Rule 6: On time vs overdue_72h vs overdue_7d
      const overdue =
        metrics.overdueTier === 'overdue_72h' ||
        metrics.overdueTier === 'overdue_7d';

      thread.contractThread = this.buildContractThread({
        threadId: thread.threadId,
        tenantId: thread.tenantId,
        projectId: thread.projectId,
        contact,
        overdueTier: metrics.overdueTier,
        hoursSinceLastResponse: metrics.hoursSinceLastResponse,
        stopFollowUpTriggered: false,
        stopReason: null,
        nextFollowUpAllowed: overdue,
        updatedAt: params.evaluatedAt,
      });

      let createdDraftId: string | null = null;
      let actionTaken: 'none' | 'remind_only' | 'internal_draft_created' = 'none';
      if (overdue) {
        if (mode === 'create_internal_draft') {
          const { draft } = this.createEvidenceBackedDraft({
            tenantId: params.tenantId,
            projectId: params.projectId,
            threadId: thread.threadId,
            recipientAlias: thread.senderAlias,
            subject: `【内部待审跟进草稿】Re: ${thread.subject}`,
            bodyText: `内部待审提示：距最后有效外发已超过 ${Math.round(metrics.hoursSinceLastResponse)} 小时（${metrics.overdueTier}），仅作人工复核草案，严禁自动外发。`,
            nextOwnerActorId: thread.ownerActorId,
            evidenceItems: [
              {
                evidenceId: `ev_overdue_${thread.threadId}`,
                title: `超期核验依据 (${metrics.overdueTier})`,
                evidenceVersion: 1,
                digestSha256: sha256Hex(
                  `${thread.threadId}:${thread.lastValidOutboundAt}:${params.evaluatedAt}`,
                ),
                excerpt: `最后有效外发 ${thread.lastValidOutboundAt}，截至 ${params.evaluatedAt} 无有效回复。`,
                verified: true,
              },
            ],
            pendingFacts: ['确认最新线下沟通进展后再决定是否人工跟进'],
            syntheticOnly: true,
            externalSendBlocked: true,
            createdAt: params.evaluatedAt,
          });
          createdDraftId = draft.draftId;
          actionTaken = 'internal_draft_created';
        } else {
          actionTaken = 'remind_only';
        }
      }

      items.push({
        threadId: thread.threadId,
        contactId: contact.contactId,
        contactDisplayName: thread.contactDisplayName,
        primaryMailboxAlias: contact.primaryMailboxAlias,
        stageLabel: thread.stageLabel,
        ownerActorId: thread.ownerActorId,
        overdueTier: metrics.overdueTier,
        hoursSinceLastResponse: Math.round(metrics.hoursSinceLastResponse),
        disposition: overdue ? 'overdue_actionable' : 'on_time',
        reason: overdue
          ? `距最后有效外发已满 ${Math.round(metrics.hoursSinceLastResponse)} 小时（${metrics.overdueTier}），尚未收到有效回复`
          : '仍在约定响应窗口内',
        actionMode: actionTaken,
        createdDraftId,
        remindersGenerated: overdue ? 1 : 0,
        contractThread: thread.contractThread,
        externalSendBlocked: true,
        externalEmailsSent: 0,
      });
    }

    const version = this.bumpTenantVersion(params.tenantId);
    const report: OverdueEvaluationReport = {
      tenantId: params.tenantId,
      projectId: params.projectId,
      evaluatedAt: params.evaluatedAt,
      overdue72hCount: items.filter(
        (i) =>
          i.disposition === 'overdue_actionable' &&
          i.overdueTier === 'overdue_72h',
      ).length,
      overdue7dCount: items.filter(
        (i) =>
          i.disposition === 'overdue_actionable' &&
          i.overdueTier === 'overdue_7d',
      ).length,
      blockedByDncCount: items.filter(
        (i) => i.disposition === 'blocked_do_not_contact',
      ).length,
      skippedCount: items.filter(
        (i) =>
          i.disposition === 'skipped_incomplete_or_unauthorized' ||
          i.disposition === 'pending_identity_verification',
      ).length,
      items,
      externalSendBlocked: true,
      externalEmailsSent: 0,
    };

    return { report, version };
  }

  /**
   * US-149: Record an inbound reply on primary OR any verified alias thread.
   * Immediately exits follow-up queue and marks existing drafts `stale_reply_received`
   * across ALL alias threads for that canonical contact.
   */
  recordInboundReply(params: {
    tenantId: string;
    threadId: string;
    senderAlias: string;
    repliedAt: string;
    replySummary: string;
  }): {
    affectedThreadIds: string[];
    staledDraftIds: string[];
    stopGateEpoch: number;
    version: number;
  } {
    IsoTimestampSchema.parse(params.repliedAt);
    const thread = this.threadsByKey.get(
      this.threadKey(params.tenantId, params.threadId),
    );
    const contact =
      this.resolveContactByIdOrAlias(params.tenantId, params.senderAlias) ??
      (thread
        ? this.resolveContactByIdOrAlias(params.tenantId, thread.contactId)
        : null);

    if (!contact) {
      throw new SyntheticMailDomainError(
        'THREAD_NOT_FOUND',
        `Unable to resolve contact/thread for reply: ${params.threadId}`,
        404,
      );
    }

    if (thread) {
      thread.latestValidInboundReplyAt = params.repliedAt;
    }
    const stopGateEpoch = this.bumpStopGateEpoch(params.tenantId);
    contact.stopGateEpoch = stopGateEpoch;

    const { affectedThreadIds, affectedDraftIds } =
      this.syncContactStopAcrossAllAliasThreads(
        params.tenantId,
        contact,
        `收到回复（${normalizeAlias(params.senderAlias)} · ${params.replySummary}），跨别名线程立即止跟并标旧草稿过时`,
        'stale_reply_received',
        params.repliedAt,
      );

    const version = this.bumpTenantVersion(params.tenantId);
    return {
      affectedThreadIds,
      staledDraftIds: affectedDraftIds,
      stopGateEpoch,
      version,
    };
  }

  /**
   * US-149 (RC3): Mark a contact (or any of its aliases) as Do-Not-Contact (`禁联`).
   * Atomically bumps `stopGateEpoch`, propagates across all alias threads & drafts,
   * and permanently blocks all future follow-ups while leaving independent contacts intact.
   */
  markContactDoNotContact(params: {
    tenantId: string;
    contactIdOrAlias: string;
    additionalAliases?: string[];
    reason: string;
    markedAt?: string;
  }): {
    contact: CanonicalContactRecord;
    affectedThreadIds: string[];
    blockedDraftIds: string[];
    stopGateEpoch: number;
    version: number;
  } {
    const nowIso = params.markedAt ?? new Date().toISOString();
    const contact = this.resolveContactByIdOrAlias(
      params.tenantId,
      params.contactIdOrAlias,
    );
    if (!contact) {
      throw new SyntheticMailDomainError(
        'CONTACT_NOT_FOUND',
        `Contact or alias not found: ${params.contactIdOrAlias}`,
        404,
      );
    }

    const stopGateEpoch = this.bumpStopGateEpoch(params.tenantId);
    contact.doNotContact = true;
    contact.doNotContactReason = params.reason;
    contact.doNotContactAt = nowIso;
    contact.stopGateEpoch = stopGateEpoch;

    if (params.additionalAliases && params.additionalAliases.length > 0) {
      const cKey = this.contactKey(params.tenantId, contact.contactId);
      for (const alias of params.additionalAliases) {
        const norm = normalizeAlias(alias);
        if (!contact.verifiedAliases.includes(norm)) {
          contact.verifiedAliases.push(norm);
        }
        this.aliasToContactKey.set(this.aliasKey(params.tenantId, norm), cKey);
      }
    }

    const { affectedThreadIds, affectedDraftIds } =
      this.syncContactStopAcrossAllAliasThreads(
        params.tenantId,
        contact,
        `禁联红线生效：${params.reason}（跨全部别名与线程阻断）`,
        'blocked_do_not_contact',
        nowIso,
      );

    const version = this.bumpTenantVersion(params.tenantId);
    return {
      contact: structuredClone(contact),
      affectedThreadIds,
      blockedDraftIds: affectedDraftIds,
      stopGateEpoch,
      version,
    };
  }

  /**
   * US-149: Defer/snooze a thread until a specific future date.
   */
  deferFollowUp(params: {
    tenantId: string;
    threadId: string;
    deferUntilAt: string;
    reason: string;
    nowIso?: string;
  }): { thread: TriagedMailThreadRecord; version: number } {
    IsoTimestampSchema.parse(params.deferUntilAt);
    const thread = this.threadsByKey.get(
      this.threadKey(params.tenantId, params.threadId),
    );
    if (!thread) {
      throw new SyntheticMailDomainError(
        'THREAD_NOT_FOUND',
        `Synthetic mail thread not found: ${params.threadId}`,
        404,
      );
    }
    const nowIso = params.nowIso ?? new Date().toISOString();
    thread.deferredUntilAt = params.deferUntilAt;
    thread.triageReason = `已暂缓至 ${params.deferUntilAt} 重查（${params.reason}）`;
    thread.updatedAt = nowIso;
    const version = this.bumpTenantVersion(params.tenantId);
    return { thread: structuredClone(thread), version };
  }

  /**
   * US-149: Record manual follow-up outcome without sending any email.
   */
  recordManualOutcome(params: {
    tenantId: string;
    threadId: string;
    outcomeNote: string;
    recordedAt?: string;
  }): { thread: TriagedMailThreadRecord; version: number } {
    const thread = this.threadsByKey.get(
      this.threadKey(params.tenantId, params.threadId),
    );
    if (!thread) {
      throw new SyntheticMailDomainError(
        'THREAD_NOT_FOUND',
        `Synthetic mail thread not found: ${params.threadId}`,
        404,
      );
    }
    const nowIso = params.recordedAt ?? new Date().toISOString();
    const contact = this.resolveContactByIdOrAlias(
      params.tenantId,
      thread.contactId,
    )!;
    thread.manualOutcomeNote = params.outcomeNote;
    thread.followUpDraftAllowed = false;
    thread.updatedAt = nowIso;
    thread.contractThread = this.buildContractThread({
      threadId: thread.threadId,
      tenantId: thread.tenantId,
      projectId: thread.projectId,
      contact,
      overdueTier: thread.contractThread.overdueTier,
      hoursSinceLastResponse: thread.contractThread.hoursSinceLastResponse,
      stopFollowUpTriggered: true,
      stopReason: `已人工记录结果：${params.outcomeNote}`,
      nextFollowUpAllowed: false,
      updatedAt: nowIso,
    });
    const version = this.bumpTenantVersion(params.tenantId);
    return { thread: structuredClone(thread), version };
  }

  /**
   * US-147 / US-149 (RC3): HARD FINAL OUTBOUND EXIT GATE.
   * - Any external action (`external_email_send`, `external_forward`,
   *   `external_mailbox_draft_write`, `external_calendar_invite`) is ALWAYS BLOCKED (`0` sends).
   * - Even internal reminder / draft readiness checks synchronously re-verify:
   *   DNC across all aliases/threads, cross-thread inbound replies, source invalidation,
   *   revoked session / stale controlEpoch, deferrals, unknown state, and stopGateEpoch!
   */
  evaluateFinalOutboundExitGate(params: {
    tenantId: string;
    projectId: string;
    threadId: string;
    recipientAlias?: string;
    draftId?: string | null;
    requestedAction:
      | 'internal_reminder'
      | 'internal_draft_ready'
      | 'external_email_send'
      | 'external_forward'
      | 'external_mailbox_draft_write'
      | 'external_calendar_invite';
    expectedStopGateEpoch?: number;
    sessionRevoked?: boolean;
    controlEpochStale?: boolean;
    deliveryStateUnknown?: boolean;
    checkedAt?: string;
  }): OutboundExitGateDecision {
    const nowIso = params.checkedAt ?? new Date().toISOString();
    const currentStopEpoch = this.getStopGateEpoch(params.tenantId);
    const thread = this.threadsByKey.get(
      this.threadKey(params.tenantId, params.threadId),
    );
    const draft = params.draftId
      ? this.draftsByKey.get(this.draftKey(params.tenantId, params.draftId))
      : null;

    const effectiveAlias = normalizeAlias(
      params.recipientAlias ??
        draft?.recipientAlias ??
        thread?.senderAlias ??
        'unknown@synth.invalid',
    );
    const contact =
      this.resolveContactByIdOrAlias(params.tenantId, effectiveAlias) ??
      (thread
        ? this.resolveContactByIdOrAlias(params.tenantId, thread.contactId)
        : null) ??
      (draft
        ? this.resolveContactByIdOrAlias(params.tenantId, draft.contactId)
        : null);

    let blockReason: ExitGateBlockReason | null = null;

    // 1. HARD SAFETY REDLINE: ZERO external sends / forwards / mailbox writes / calendar invites EVER!
    if (
      params.requestedAction === 'external_email_send' ||
      params.requestedAction === 'external_forward' ||
      params.requestedAction === 'external_mailbox_draft_write' ||
      params.requestedAction === 'external_calendar_invite'
    ) {
      blockReason = 'EXTERNAL_SEND_HARD_FORBIDDEN';
    } else if (params.sessionRevoked || params.controlEpochStale) {
      // 2. Revocation / stale control epoch fail-closed
      blockReason = 'REVOKED_OR_STALE_CONTROL_EPOCH';
    } else if (params.deliveryStateUnknown) {
      // 3. Unknown state must never retry/re-send
      blockReason = 'UNKNOWN_DELIVERY_STATE_NO_RETRY';
    } else if (contact?.doNotContact) {
      // 4. Canonical contact or ANY verified alias is Do-Not-Contact (`禁联`)
      blockReason = 'DO_NOT_CONTACT_ACTIVE';
    } else if (thread?.explicitlyExcluded) {
      blockReason = 'EXPLICITLY_EXCLUDED';
    } else if (
      params.expectedStopGateEpoch !== undefined &&
      params.expectedStopGateEpoch < currentStopEpoch &&
      contact &&
      contact.stopGateEpoch > params.expectedStopGateEpoch
    ) {
      // 5. Concurrent stop-gate epoch fence tripped for this contact!
      blockReason = 'STOP_GATE_EPOCH_STALE';
    } else if (
      thread?.contractThread.stopFollowUpTriggered ||
      (thread?.latestValidInboundReplyAt &&
        thread.lastValidOutboundAt &&
        Date.parse(thread.latestValidInboundReplyAt) >=
          Date.parse(thread.lastValidOutboundAt))
    ) {
      blockReason = 'REPLY_RECEIVED_CROSS_THREAD';
    } else if (thread && thread.identityStatus !== 'verified') {
      blockReason = 'IDENTITY_UNVERIFIED';
    } else if (
      thread?.deferredUntilAt &&
      Date.parse(nowIso) < Date.parse(thread.deferredUntilAt)
    ) {
      blockReason = 'DEFERRED_UNTIL_LATER';
    } else if (draft) {
      if (draft.status === 'invalidated_source_changed') {
        blockReason = 'SOURCE_INVALIDATED';
      } else if (draft.status === 'blocked_do_not_contact') {
        blockReason = 'DO_NOT_CONTACT_ACTIVE';
      } else if (draft.status === 'stale_reply_received') {
        blockReason = 'REPLY_RECEIVED_CROSS_THREAD';
      } else if (
        draft.status === 'abandoned' ||
        draft.status === 'blocked_unauthorized' ||
        draft.status === 'returned_for_revision'
      ) {
        blockReason = 'DRAFT_NOT_VALID';
      }
    }

    const blocked = blockReason !== null;
    const decision: OutboundExitGateDecision = {
      gateCheckId: `gate_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: params.tenantId,
      projectId: params.projectId,
      threadId: params.threadId,
      contactId: contact?.contactId ?? thread?.contactId ?? 'unknown_contact',
      recipientAlias: effectiveAlias,
      draftId: params.draftId ?? null,
      requestedAction: params.requestedAction,
      allowedInternalAction: !blocked,
      blocked,
      blockReason,
      stopGateEpochChecked: currentStopEpoch,
      remindersDispatched:
        !blocked && params.requestedAction === 'internal_reminder' ? 1 : 0,
      syntheticOnly: true,
      externalSendBlocked: true,
      externalEmailsSent: 0,
      externalForwardsCount: 0,
      externalMailboxWrites: 0,
      calendarInvitesSent: 0,
      checkedAt: nowIso,
    };

    const logs = this.exitGateLogByTenant.get(params.tenantId) ?? [];
    logs.push(decision);
    this.exitGateLogByTenant.set(params.tenantId, logs);
    return structuredClone(decision);
  }

  /**
   * US-149 (RC3): Deterministic concurrent race harness proving that when a Do-Not-Contact
   * flag races with queued old reminders/drafts (including across alias threads),
   * the final exit gate commits DNC first / fences by stopGateEpoch so ZERO reminders or sends
   * bypass the gate, while an independent contact remains completely unaffected.
   */
  async executeConcurrentDncAndDeliveryRace(params: {
    tenantId: string;
    projectId: string;
    dncContactIdOrAlias: string;
    dncReason: string;
    dncCompetingThreadIds: string[];
    dncCompetingDraftId?: string | null;
    independentThreadId: string;
    checkedAt?: string;
  }): Promise<{
    dncAppliedEpoch: number;
    dncDecisions: OutboundExitGateDecision[];
    independentDecision: OutboundExitGateDecision;
    dncRemindersDispatchedTotal: number;
    externalEmailsSentTotal: 0;
  }> {
    const nowIso = params.checkedAt ?? new Date().toISOString();
    const staleEpochBeforeRace = this.getStopGateEpoch(params.tenantId);

    // Concurrent race: DNC commit runs synchronously ahead of microtask-scheduled final exit gate checks,
    // modeling atomic control-plane epoch publication before outbound exit gate commit.
    const dncTask = Promise.resolve().then(() =>
      this.markContactDoNotContact({
        tenantId: params.tenantId,
        contactIdOrAlias: params.dncContactIdOrAlias,
        reason: params.dncReason,
        markedAt: nowIso,
      }),
    );

    const competingDeliveryTasks = params.dncCompetingThreadIds.map(
      (threadId, idx) =>
        Promise.resolve()
          .then(() => Promise.resolve()) // Exit gate yields to microtask barrier so atomic stopGateEpoch is visible
          .then(() =>
            this.evaluateFinalOutboundExitGate({
              tenantId: params.tenantId,
              projectId: params.projectId,
              threadId,
              draftId: idx === 0 ? (params.dncCompetingDraftId ?? null) : null,
              requestedAction: 'internal_reminder',
              expectedStopGateEpoch: staleEpochBeforeRace,
              checkedAt: nowIso,
            }),
          ),
    );

    const independentTask = Promise.resolve()
      .then(() => Promise.resolve())
      .then(() =>
        this.evaluateFinalOutboundExitGate({
          tenantId: params.tenantId,
          projectId: params.projectId,
          threadId: params.independentThreadId,
          requestedAction: 'internal_reminder',
          expectedStopGateEpoch: staleEpochBeforeRace,
          checkedAt: nowIso,
        }),
      );

    const [dncResult, independentDecision, ...dncDecisions] = await Promise.all([
      dncTask,
      independentTask,
      ...competingDeliveryTasks,
    ]);

    const dncRemindersDispatchedTotal = dncDecisions.reduce(
      (sum, d) => sum + d.remindersDispatched,
      0,
    );

    return {
      dncAppliedEpoch: dncResult.stopGateEpoch,
      dncDecisions,
      independentDecision,
      dncRemindersDispatchedTotal,
      externalEmailsSentTotal: 0,
    };
  }

  getWorkspaceSnapshot(params: {
    tenantId: string;
    projectId?: string;
  }): {
    version: number;
    stopGateEpoch: number;
    syntheticOnly: true;
    externalSendBlocked: true;
    externalEmailsSent: 0;
    mailboxDirectOps: 0;
    threads: TriagedMailThreadRecord[];
    drafts: SyntheticMailDraftRecord[];
    doNotContactList: CanonicalContactRecord[];
    exitGateAuditLog: OutboundExitGateDecision[];
  } {
    const threads = Array.from(this.threadsByKey.values())
      .filter(
        (t) =>
          t.tenantId === params.tenantId &&
          (!params.projectId || t.projectId === params.projectId),
      )
      .map((t) => structuredClone(t));

    const drafts = Array.from(this.draftsByKey.values())
      .filter(
        (d) =>
          d.tenantId === params.tenantId &&
          (!params.projectId || d.projectId === params.projectId),
      )
      .map((d) => structuredClone(d));

    const doNotContactList = Array.from(this.contactsByKey.values())
      .filter((c) => c.tenantId === params.tenantId && c.doNotContact)
      .map((c) => structuredClone(c));

    const exitGateAuditLog = (
      this.exitGateLogByTenant.get(params.tenantId) ?? []
    )
      .filter((l) => !params.projectId || l.projectId === params.projectId)
      .map((l) => structuredClone(l));

    return {
      version: this.getTenantVersion(params.tenantId),
      stopGateEpoch: this.getStopGateEpoch(params.tenantId),
      syntheticOnly: true,
      externalSendBlocked: true,
      externalEmailsSent: 0,
      mailboxDirectOps: 0,
      threads,
      drafts,
      doNotContactList,
      exitGateAuditLog,
    };
  }

  /**
   * Validates that a draft exists and belongs to the caller's tenant (for preview with revocation guard).
   */
  getDraftForPreview(params: {
    tenantId: string;
    draftId: string;
    sessionRevoked?: boolean;
  }): SyntheticMailDraftRecord {
    if (params.sessionRevoked) {
      throw new SyntheticMailDomainError(
        'SESSION_REVOKED_PREVIEW_DENIED',
        '失权端无法预览草稿内容 (US-149)',
        401,
      );
    }
    const draft = this.draftsByKey.get(
      this.draftKey(params.tenantId, params.draftId),
    );
    if (!draft) {
      throw new SyntheticMailDomainError(
        'DRAFT_NOT_FOUND',
        `Draft not found: ${params.draftId}`,
        404,
      );
    }
    return structuredClone(draft);
  }
}

const globalForSyntheticMail = globalThis as unknown as {
  __opcorbitSyntheticMailGateService?: SyntheticMailGateService;
};

export function getSyntheticMailGateService(): SyntheticMailGateService {
  if (!globalForSyntheticMail.__opcorbitSyntheticMailGateService) {
    globalForSyntheticMail.__opcorbitSyntheticMailGateService =
      new SyntheticMailGateService();
  }
  return globalForSyntheticMail.__opcorbitSyntheticMailGateService;
}

export function resetSyntheticMailGateService(): SyntheticMailGateService {
  globalForSyntheticMail.__opcorbitSyntheticMailGateService =
    new SyntheticMailGateService();
  return globalForSyntheticMail.__opcorbitSyntheticMailGateService;
}
