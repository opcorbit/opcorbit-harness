'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  ArchiveRestore,
  Ban,
  CheckCircle2,
  Clock,
  FileCheck2,
  Link2,
  ListOrdered,
  Lock,
  MailCheck,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { Badge, Button, Card } from '@/ui/harness';
import type {
  SyntheticMailTriageCategory,
} from '@/domain/daily/synthetic-mail-p7';
import type { CaptureCategory } from '@/domain/daily/capture-priority-p6-opt';

export interface SyntheticMailCapturePanelProps {
  initialTab?: ActiveWorkspaceTab;
  operatorLabel?: string;
  projectLabel?: string;
}

type ActiveWorkspaceTab = 'p7_mail' | 'p6_capture' | 'opt_morning';

interface UiMailThread {
  threadId: string;
  contactId: string;
  contactName: string;
  senderAlias: string;
  subject: string;
  category: SyntheticMailTriageCategory;
  folded: boolean;
  foldedReason: string | null;
  triageReason: string;
  overdueLabel: '72h 超期' | '7 天超期' | '正常/不催办';
  doNotContact: boolean;
  replied: boolean;
  nextFollowUpAllowed: boolean;
}

interface UiMailDraft {
  draftId: string;
  threadId: string;
  recipientAlias: string;
  draftVersion: number;
  subject: string;
  evidenceSummary: string;
  pendingFact: string;
  status:
    | 'pending_review'
    | 'approved_internal_only'
    | 'returned_for_revision'
    | 'invalidated_source_changed'
    | 'stale_reply_received'
    | 'blocked_do_not_contact';
}

interface UiQuickCapture {
  captureId: string;
  rawContent: string;
  lazyLinkUrl: string | null;
  sourceSurface: 'iPhone 快捷栏' | 'Mac 工作台';
  capturedAt: string;
  storageLocation: string;
  status: 'captured_raw' | 'pre_classified' | 'unclassified_pending' | 'confirmed' | 'undone';
  suggestedCategory: CaptureCategory;
  undoToken: string;
  duplicateGroupTag: string | null;
  handedTo03: boolean;
}

interface UiMorningConclusion {
  conclusionId: string;
  title: string;
  yesterdayJudgment: string;
  currentEvidence: string;
  sourceVersionRef: string;
  currentVersionRef: string;
  status: 'confirmed' | 'conflict_needs_verification';
  conflictReason: string | null;
  assigneeLabel: string | null;
  reviewDate: string | null;
}

interface UiPriorityTask {
  itemId: string;
  projectName: string;
  title: string;
  bucket: 'today' | 'waiting';
  rationale: string;
  waitingOn: string | null;
  nextReviewAt: string | null;
}

const INITIAL_THREADS: UiMailThread[] = [
  {
    threadId: 'thr_p7_priority_72h',
    contactId: 'cnt_alpha_buyer',
    contactName: '华东试点客户·林经理（合成）',
    senderAlias: 'lin.buyer@synth-alpha.invalid',
    subject: '【重要】关于试点报价条款与验收节点确认',
    category: 'priority_action_required',
    folded: false,
    foldedReason: null,
    triageReason: '7 选 2 重点线程 #1：涉及报价条款与验收 SLA，距最后有效外发已超 72 小时',
    overdueLabel: '72h 超期',
    doNotContact: false,
    replied: false,
    nextFollowUpAllowed: true,
  },
  {
    threadId: 'thr_p7_priority_7d',
    contactId: 'cnt_beta_procurement',
    contactName: '华南渠道合作方·周总监（合成）',
    senderAlias: 'zhou.proc@synth-beta.invalid',
    subject: '【重要】合同附件盖章进度与回款里程碑确认',
    category: 'priority_action_required',
    folded: false,
    foldedReason: null,
    triageReason: '7 选 2 重点线程 #2：距最后有效外发已满 7 天，可选仅提醒或生成内部草稿',
    overdueLabel: '7 天超期',
    doNotContact: false,
    replied: false,
    nextFollowUpAllowed: true,
  },
  {
    threadId: 'thr_p7_uncertain_03',
    contactId: 'cnt_gamma_unknown',
    contactName: '未确认联系人·陈先生（合成）',
    senderAlias: 'chen.maybe@synth-gamma.invalid',
    subject: '咨询一下你们最近的合作资料',
    category: 'uncertain_human_review',
    folded: false,
    foldedReason: null,
    triageReason: '身份与项目归属未核清，保留待人工查看（不催办）',
    overdueLabel: '正常/不催办',
    doNotContact: false,
    replied: false,
    nextFollowUpAllowed: false,
  },
  {
    threadId: 'thr_p7_newsletter_04',
    contactId: 'cnt_news_vendor',
    contactName: '行业周报合成源',
    senderAlias: 'digest@synth-newsletter.invalid',
    subject: '【周刊】2026 企业软件趋势摘要',
    category: 'newsletter_promotion',
    folded: true,
    foldedReason: '订阅/推广噪音，已折叠（可随时找回并纠偏）',
    triageReason: '低优先级订阅噪音',
    overdueLabel: '正常/不催办',
    doNotContact: false,
    replied: false,
    nextFollowUpAllowed: false,
  },
  {
    threadId: 'thr_p7_sysnotify_05',
    contactId: 'cnt_sys_mailer',
    contactName: '合成工单自动通知',
    senderAlias: 'noreply@synth-system.invalid',
    subject: '系统自动通知：每日归档快照已完成',
    category: 'automated_system_notification',
    folded: true,
    foldedReason: '系统自动回执通知，已折叠（可随时找回）',
    triageReason: '自动系统通知',
    overdueLabel: '正常/不催办',
    doNotContact: false,
    replied: false,
    nextFollowUpAllowed: false,
  },
  {
    threadId: 'thr_p7_dnc_primary',
    contactId: 'cnt_dnc_restricted',
    contactName: '禁联测试对象·赵女士（合成）',
    senderAlias: 'zhao.primary@synth-dnc.invalid',
    subject: '历史沟通线程 A（客户已声明禁联）',
    category: 'explicitly_excluded_or_dnc',
    folded: true,
    foldedReason: '联系人禁联（优先于白名单与超期，跨线程阻断）',
    triageReason: '禁联已锁，0 催办 / 0 草稿',
    overdueLabel: '正常/不催办',
    doNotContact: true,
    replied: false,
    nextFollowUpAllowed: false,
  },
  {
    threadId: 'thr_p7_dnc_alias_thread',
    contactId: 'cnt_dnc_restricted',
    contactName: '禁联测试对象·赵女士别名（合成）',
    senderAlias: 'zhao.alias@synth-dnc.invalid',
    subject: '切换新线程与别名邮箱的往来记录 B',
    category: 'explicitly_excluded_or_dnc',
    folded: true,
    foldedReason: '同联系人别名换链同步受禁联约束，恢复折叠后也禁止催办',
    triageReason: '跨别名线程禁联已锁，0 催办',
    overdueLabel: '正常/不催办',
    doNotContact: true,
    replied: false,
    nextFollowUpAllowed: false,
  },
];

const INITIAL_DRAFT: UiMailDraft = {
  draftId: 'draft_p7_demo_01',
  threadId: 'thr_p7_priority_72h',
  recipientAlias: 'lin.buyer@synth-alpha.invalid',
  draftVersion: 1,
  subject: '【内部待审】Re: 试点报价条款与验收节点确认',
  evidenceSummary: '绑定 03 证据摘要 ev_alpha_quote_1 (v1) · 核对时间 09:00',
  pendingFact: '待核事实：买方书面签字版 SLA 交付日尚未回传',
  status: 'pending_review',
};

const INITIAL_CAPTURES: UiQuickCapture[] = [
  {
    captureId: 'cap_demo_01',
    rawContent: '明天上午确认试点报价单待办并核对回款日',
    lazyLinkUrl: 'https://synth-docs.invalid/quote-v1',
    sourceSurface: 'iPhone 快捷栏',
    capturedAt: '08:32',
    storageLocation: 'inbox/captures/proj_synth_pilot_a/cap_demo_01',
    status: 'captured_raw',
    suggestedCategory: 'followup_todo',
    undoToken: 'undo_demo_tok_01',
    duplicateGroupTag: '疑似重复组 #1（保留两条出处）',
    handedTo03: false,
  },
  {
    captureId: 'cap_demo_02',
    rawContent: '客户意向商机：华东渠道询问二期私有化报价线索',
    lazyLinkUrl: null,
    sourceSurface: 'Mac 工作台',
    capturedAt: '08:40',
    storageLocation: 'inbox/captures/proj_synth_pilot_a/cap_demo_02',
    status: 'captured_raw',
    suggestedCategory: 'opportunity_note',
    undoToken: 'undo_demo_tok_02',
    duplicateGroupTag: null,
    handedTo03: false,
  },
];

const INITIAL_CONCLUSIONS: UiMorningConclusion[] = [
  {
    conclusionId: 'conc_01',
    title: '试点报价区间结论',
    yesterdayJudgment: '昨日结论：报价保持 188,000 元，无需额外私有化评估',
    currentEvidence: '当前证据 v2：报价更新为 246,000 元（含私有化部署评估），与昨日结论冲突',
    sourceVersionRef: 'ev_alpha_quote_1@v1',
    currentVersionRef: 'ev_alpha_quote_2@v2',
    status: 'conflict_needs_verification',
    conflictReason: '证据版本与摘要已变化，列为待核（只读比对，未改动原源）',
    assigneeLabel: null,
    reviewDate: null,
  },
  {
    conclusionId: 'conc_02',
    title: '合规留痕要求确认',
    yesterdayJudgment: '昨日结论：所有外部发送走合成只读闸门，保留审批版本号',
    currentEvidence: '当前证据 v1：与昨日一致，无变更',
    sourceVersionRef: 'ev_policy_01@v1',
    currentVersionRef: 'ev_policy_01@v1',
    status: 'confirmed',
    conflictReason: null,
    assigneeLabel: null,
    reviewDate: null,
  },
];

const INITIAL_PRIORITIES: UiPriorityTask[] = [
  {
    itemId: 'pt_alpha',
    projectName: '项目甲（华东试点）',
    title: '核对 72h 超期报价依据并决定内部草稿',
    bucket: 'today',
    rationale: '优先级分 95：今日截止窗口前需人工确认报价冲突',
    waitingOn: null,
    nextReviewAt: null,
  },
  {
    itemId: 'pt_gamma',
    projectName: '项目丙（交付复核）',
    title: '确认品牌单页修改意见与版本留痕',
    bucket: 'today',
    rationale: '优先级分 82：已齐备证据，今日可直接完成复核',
    waitingOn: null,
    nextReviewAt: null,
  },
  {
    itemId: 'pt_beta',
    projectName: '项目乙（法务会签）',
    title: '等待对方采购法务回传盖章附件',
    bucket: 'waiting',
    rationale: '外部依赖未回传，暂不占今日主队列',
    waitingOn: '对方采购法务·周总监',
    nextReviewAt: '2026-12-30 10:00',
  },
];

const CATEGORY_LABELS: Record<SyntheticMailTriageCategory, string> = {
  priority_action_required: '重要待处理',
  uncertain_human_review: '待人工核实',
  newsletter_promotion: '订阅/推广噪音（折叠）',
  automated_system_notification: '系统自动通知（折叠）',
  explicitly_excluded_or_dnc: '明确排除 / 禁联',
};

const CAPTURE_CATEGORY_LABELS: Record<CaptureCategory, string> = {
  opportunity_note: '商机线索候选（非自动进 03）',
  followup_todo: '跟进待办（仅建一次）',
  deliverable_feedback: '交付反馈',
  knowledge_candidate: '知识候选',
};

export function SyntheticMailCapturePanel({
  initialTab = 'p7_mail',
  operatorLabel = '值守负责人',
  projectLabel = '合成试点项目甲',
}: SyntheticMailCapturePanelProps) {
  const [activeTab, setActiveTab] = useState<ActiveWorkspaceTab>(initialTab);
  const [threads, setThreads] = useState<UiMailThread[]>(INITIAL_THREADS);
  const [draft, setDraft] = useState<UiMailDraft>(INITIAL_DRAFT);
  const [lockScreenMode, setLockScreenMode] = useState(false);

  const [captures, setCaptures] = useState<UiQuickCapture[]>(INITIAL_CAPTURES);
  const [newCaptureText, setNewCaptureText] = useState('');
  const [newCaptureLink, setNewCaptureLink] = useState('');
  const [modelAuthGranted, setModelAuthGranted] = useState(false);

  const [conclusions, setConclusions] =
    useState<UiMorningConclusion[]>(INITIAL_CONCLUSIONS);
  const [priorities, setPriorities] = useState<UiPriorityTask[]>(INITIAL_PRIORITIES);

  const [statusNotice, setStatusNotice] = useState<{
    tone: 'good' | 'warn' | 'bad';
    message: string;
  } | null>(null);

  const priorityCount = threads.filter(
    (t) => t.category === 'priority_action_required',
  ).length;
  const foldedCount = threads.filter((t) => t.folded).length;

  const handleTriggerReplyOrDnc = (
    threadId: string,
    mode: 'reply' | 'dnc',
  ) => {
    const target = threads.find((t) => t.threadId === threadId);
    if (!target) return;
    setThreads((prev) =>
      prev.map((item) => {
        if (item.contactId !== target.contactId) return item;
        return {
          ...item,
          replied: mode === 'reply' ? true : item.replied,
          doNotContact: mode === 'dnc' ? true : item.doNotContact,
          category:
            mode === 'dnc' ? 'explicitly_excluded_or_dnc' : item.category,
          folded: mode === 'dnc' ? true : item.folded,
          nextFollowUpAllowed: false,
          triageReason:
            mode === 'dnc'
              ? '禁联跨线程生效：已阻断该联系人全部别名线程催办，其他客户不受影响'
              : '收到有效回复：已立即退出催办队列并标旧草稿过时',
        };
      }),
    );

    if (draft.threadId === threadId || target.contactId === 'cnt_alpha_buyer') {
      setDraft((prev) => ({
        ...prev,
        status:
          mode === 'dnc' ? 'blocked_do_not_contact' : 'stale_reply_received',
      }));
    }

    setStatusNotice({
      tone: 'warn',
      message:
        mode === 'dnc'
          ? `已对联系人 ${target.contactName} 启用禁联（跨全部别名线程同步生效），最终出站闸门已阻断（0 催办 / 0 外发），其他独立客户不受影响。`
          : `线程 ${threadId} 已收到回复：催办队列立即清空，关联旧草稿已标为过时（0 外发）。`,
    });
  };

  const handleRestoreFolded = (threadId: string) => {
    const target = threads.find((t) => t.threadId === threadId);
    if (!target) return;
    if (target.doNotContact) {
      setThreads((prev) =>
        prev.map((item) =>
          item.threadId === threadId ? { ...item, folded: false } : item,
        ),
      );
      setStatusNotice({
        tone: 'bad',
        message:
          '已展开查看折叠记录，但该联系人处于禁联状态：恢复折叠后依然严禁产生任何催办或草稿（0 催办）。',
      });
      return;
    }
    setThreads((prev) =>
      prev.map((item) =>
        item.threadId === threadId
          ? {
              ...item,
              folded: false,
              category: 'uncertain_human_review',
              triageReason: '人工从折叠区找回并移入待人工核实',
            }
          : item,
      ),
    );
    setStatusNotice({
      tone: 'good',
      message: `已找回线程 ${threadId} 并完成人工分类纠偏（未直接操作外部邮箱）。`,
    });
  };

  const handleDraftAction = (
    action: 'approve' | 'return' | 'invalidate_source',
  ) => {
    if (action === 'invalidate_source') {
      setDraft((prev) => ({
        ...prev,
        status: 'invalidated_source_changed',
      }));
      setStatusNotice({
        tone: 'bad',
        message:
          '来源依据已失效：关联内部草稿立即失效，真实外发/转发/写外部邮箱/日历邀请均为 0 次。',
      });
      return;
    }
    if (
      action === 'approve' &&
      (draft.status === 'invalidated_source_changed' ||
        draft.status === 'blocked_do_not_contact' ||
        draft.status === 'stale_reply_received')
    ) {
      setStatusNotice({
        tone: 'bad',
        message:
          '草稿已失效、过时或受禁联阻断，最终出站闸门拒绝批准（0 次外发）。',
      });
      return;
    }
    setDraft((prev) => ({
      ...prev,
      status:
        action === 'approve' ? 'approved_internal_only' : 'returned_for_revision',
    }));
    setStatusNotice({
      tone: 'good',
      message:
        action === 'approve'
          ? `仅记录内部文案版本 v${draft.draftVersion} 已批准，未写入外部邮箱草稿且未发送任何邮件（externalSendBlocked=true）。`
          : '已退回草稿等待修订。',
    });
  };

  const handleQuickCapture = () => {
    const trimmed = newCaptureText.trim();
    if (!trimmed) return;
    const id = `cap_ui_${captures.length + 1}`;
    const item: UiQuickCapture = {
      captureId: id,
      rawContent: trimmed,
      lazyLinkUrl: newCaptureLink.trim() || null,
      sourceSurface: 'Mac 工作台',
      capturedAt: '刚刚',
      storageLocation: `inbox/captures/proj_synth_pilot_a/${id}`,
      status: 'captured_raw',
      suggestedCategory: trimmed.includes('商机')
        ? 'opportunity_note'
        : trimmed.includes('待办')
          ? 'followup_todo'
          : 'knowledge_candidate',
      undoToken: `undo_tok_${id}`,
      duplicateGroupTag: null,
      handedTo03: false,
    };
    setCaptures((prev) => [item, ...prev]);
    setNewCaptureText('');
    setNewCaptureLink('');
    setStatusNotice({
      tone: 'good',
      message:
        '已保存快速采集记录（原链接仅作惰性引用：0 次网页抓取，0 次自动推理）。',
    });
  };

  const handleBotClassifyAll = () => {
    if (!modelAuthGranted) {
      setStatusNotice({
        tone: 'warn',
        message:
          'Bot 预分类需先勾选“单独授予受限记忆与模型分类许可”（未授权不发起模型调用）。',
      });
      return;
    }
    setCaptures((prev) =>
      prev.map((c) => ({
        ...c,
        status:
          c.rawContent.includes('待办') || c.rawContent.includes('商机')
            ? 'pre_classified'
            : 'unclassified_pending',
      })),
    );
    setStatusNotice({
      tone: 'good',
      message:
        '已按受限记忆范围完成 Bot 预分类：疑似重复仅建议合并并保留双出处，归属不明留在待分类，全部支持一键撤销。',
    });
  };

  const handleUndoCapture = (captureId: string) => {
    setCaptures((prev) =>
      prev.map((c) =>
        c.captureId === captureId
          ? { ...c, status: 'undone', handedTo03: false }
          : c,
      ),
    );
    setStatusNotice({
      tone: 'warn',
      message: `已凭撤销令牌恢复采集项 ${captureId} 至分类前状态。`,
    });
  };

  const handleHandoffLead03 = (captureId: string) => {
    setCaptures((prev) =>
      prev.map((c) =>
        c.captureId === captureId
          ? { ...c, status: 'confirmed', handedTo03: true }
          : c,
      ),
    );
    setStatusNotice({
      tone: 'good',
      message: `已由人工显式确认将线索候选 ${captureId} 转交 03 商机查证。`,
    });
  };

  const handleAssignConflict = (conclusionId: string) => {
    setConclusions((prev) =>
      prev.map((c) =>
        c.conclusionId === conclusionId
          ? { ...c, assigneeLabel: operatorLabel, reviewDate: '2026-12-29' }
          : c,
      ),
    );
    setStatusNotice({
      tone: 'good',
      message: `已为冲突结论 ${conclusionId} 指定补证人「${operatorLabel}」与复查日 2026-12-29（只读核实，未修改原源）。`,
    });
  };

  const handleSwapTodayOrder = () => {
    setPriorities((prev) => {
      const todayItems = prev.filter((p) => p.bucket === 'today');
      const waitingItems = prev.filter((p) => p.bucket === 'waiting');
      if (todayItems.length < 2) return prev;
      return [todayItems[1]!, todayItems[0]!, ...todayItems.slice(2), ...waitingItems];
    });
    setStatusNotice({
      tone: 'good',
      message: '已更新今日多项目执行顺序（仅调整个人排序视图，启动 Agent 0 次）。',
    });
  };

  return (
    <div
      data-testid="synthetic-mail-capture-panel"
      style={{ display: 'grid', gap: 16, minWidth: 0 }}
    >
      <Card
        title="合成邮件闸门、快速采集与晨间排序（W3 · P6/P7/OPT）"
        subtitle={`${projectLabel} · ${operatorLabel}`}
        pretty
      >
        <div className="h wrap" style={{ gap: 8, marginBottom: 12 }}>
          <Badge tone="good">
            <ShieldCheck size={13} aria-hidden="true" />
            <span data-testid="p7-hard-exit-gate-badge">
              externalSendBlocked=true · 真实外发/写邮箱/日历邀请恒为 0
            </span>
          </Badge>
          <Badge tone="info">
            <Lock size={13} aria-hidden="true" />
            <span>禁联跨别名线程原子生效 · 仅合成夹具视图</span>
          </Badge>
          <Badge tone="neutral">
            <span>覆盖 US-116, 117, 143, 144, 146..149</span>
          </Badge>
        </div>

        <div className="h wrap" style={{ gap: 8 }}>
          <Button
            variant={activeTab === 'p7_mail' ? 'primary' : 'default'}
            style={{ minHeight: 44 }}
            onClick={() => setActiveTab('p7_mail')}
            data-testid="tab-p7-mail"
          >
            <MailCheck size={14} aria-hidden="true" />
            <span>合成邮件与止跟闸门 ({priorityCount}/7 重点)</span>
          </Button>
          <Button
            variant={activeTab === 'p6_capture' ? 'primary' : 'default'}
            style={{ minHeight: 44 }}
            onClick={() => setActiveTab('p6_capture')}
            data-testid="tab-p6-capture"
          >
            <Sparkles size={14} aria-hidden="true" />
            <span>快速采集与可撤分类 ({captures.length})</span>
          </Button>
          <Button
            variant={activeTab === 'opt_morning' ? 'primary' : 'default'}
            style={{ minHeight: 44 }}
            onClick={() => setActiveTab('opt_morning')}
            data-testid="tab-opt-morning"
          >
            <ListOrdered size={14} aria-hidden="true" />
            <span>晨间核实与多项目排序</span>
          </Button>
        </div>

        {statusNotice && (
          <div
            className={`notice ${statusNotice.tone === 'good' ? 'soft' : 'warn'}`}
            role="status"
            data-testid="w3-s6-status-banner"
            style={{ marginTop: 12 }}
          >
            {statusNotice.tone === 'bad' ? (
              <ShieldAlert size={16} aria-hidden="true" />
            ) : (
              <AlertTriangle size={16} aria-hidden="true" />
            )}
            <div className="grow">{statusNotice.message}</div>
          </div>
        )}
      </Card>

      {activeTab === 'p7_mail' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <Card
            title="US-147 证据绑定回复草稿审阅（0 外发硬闸门）"
            subtitle={`草稿 ${draft.draftId} · v${draft.draftVersion} · 收件人 ${draft.recipientAlias}`}
          >
            <div style={{ display: 'grid', gap: 10 }}>
              <div className="h wrap" style={{ gap: 8 }}>
                <Badge
                  tone={
                    draft.status === 'approved_internal_only'
                      ? 'good'
                      : draft.status === 'pending_review'
                        ? 'warn'
                        : 'bad'
                  }
                >
                  状态：{draft.status}
                </Badge>
                <Badge tone="neutral">外部邮件发送：0 次</Badge>
                <Button
                  variant="ghost"
                  style={{ minHeight: 44 }}
                  onClick={() => setLockScreenMode((v) => !v)}
                >
                  {lockScreenMode ? '切换工作台详情视图' : '预览低敏锁屏提示'}
                </Button>
              </div>

              {lockScreenMode ? (
                <div className="notice soft" data-testid="p7-lockscreen-preview">
                  <Lock size={15} aria-hidden="true" />
                  <div className="grow">
                    <strong>锁屏低敏提示：</strong>有 1 条待审重要事项（{draft.threadId}
                    ），已隐藏正文、金额与收件人地址，解锁后查看依据。
                  </div>
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  <div className="notice soft">
                    <strong>依据：</strong>
                    {draft.evidenceSummary}
                  </div>
                  <div className="notice warn">
                    <strong>{draft.pendingFact}</strong>
                  </div>
                </div>
              )}

              <div className="h wrap" style={{ gap: 8 }}>
                <Button
                  variant="primary"
                  style={{ minHeight: 44 }}
                  onClick={() => handleDraftAction('approve')}
                  data-testid="p7-approve-draft-btn"
                >
                  <FileCheck2 size={14} aria-hidden="true" />
                  <span>仅批准内部文案版本 v{draft.draftVersion}</span>
                </Button>
                <Button
                  style={{ minHeight: 44 }}
                  onClick={() => handleDraftAction('return')}
                >
                  退回修订
                </Button>
                <Button
                  style={{ minHeight: 44 }}
                  onClick={() => handleDraftAction('invalidate_source')}
                  data-testid="p7-invalidate-source-btn"
                >
                  模拟依据失效（原稿失效·0 外发）
                </Button>
              </div>
            </div>
          </Card>

          <Card
            title="US-146 / 148 / 149 邮件 5 类降噪分诊、超期核验与跨别名止跟"
            subtitle={`总计 ${threads.length} 线程 · 重点 ${priorityCount} 条 · 折叠 ${foldedCount} 条`}
          >
            <div style={{ display: 'grid', gap: 10 }}>
              {threads.map((t) => (
                <div
                  key={t.threadId}
                  data-testid={`mail-thread-${t.threadId}`}
                  className="tile"
                  style={{ padding: '12px 14px', display: 'grid', gap: 8 }}
                >
                  <div className="between">
                    <strong>{t.subject}</strong>
                    <small className="mono">{t.senderAlias}</small>
                  </div>
                  <div className="h wrap" style={{ gap: 6 }}>
                    <Badge
                      tone={
                        t.category === 'priority_action_required'
                          ? 'warn'
                          : t.category === 'explicitly_excluded_or_dnc'
                            ? 'bad'
                            : 'neutral'
                      }
                    >
                      {CATEGORY_LABELS[t.category]}
                    </Badge>
                    <Badge tone={t.overdueLabel === '正常/不催办' ? 'neutral' : 'info'}>
                      <Clock size={12} aria-hidden="true" />
                      <span>{t.overdueLabel}</span>
                    </Badge>
                    {t.doNotContact && (
                      <Badge tone="bad">
                        <Ban size={12} aria-hidden="true" />
                        <span>禁联生效（跨别名阻断）</span>
                      </Badge>
                    )}
                    {t.replied && <Badge tone="good">已收到回复·止跟</Badge>}
                  </div>
                  <p style={{ fontSize: 13, margin: 0 }}>{t.triageReason}</p>
                  {t.foldedReason && (
                    <div className="notice soft" style={{ fontSize: 12 }}>
                      折叠理由（可找回）：{t.foldedReason}
                    </div>
                  )}
                  <div className="h wrap" style={{ gap: 8 }}>
                    {t.folded ? (
                      <Button
                        style={{ minHeight: 44 }}
                        onClick={() => handleRestoreFolded(t.threadId)}
                      >
                        <ArchiveRestore size={14} aria-hidden="true" />
                        <span>查看/恢复折叠项</span>
                      </Button>
                    ) : (
                      <>
                        <Button
                          style={{ minHeight: 44 }}
                          onClick={() => handleTriggerReplyOrDnc(t.threadId, 'reply')}
                        >
                          <CheckCircle2 size={14} aria-hidden="true" />
                          <span>模拟收到回复（立即止跟）</span>
                        </Button>
                        <Button
                          style={{ minHeight: 44 }}
                          onClick={() => handleTriggerReplyOrDnc(t.threadId, 'dnc')}
                        >
                          <Ban size={14} aria-hidden="true" />
                          <span>标记禁联（跨别名阻断）</span>
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

      {activeTab === 'p6_capture' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <Card
            title="US-143 快速采集（文字 + 惰性链接）"
            subtitle="0 次网页抓取 · 0 次自动推理 · Mac/iPhone 可找回"
          >
            <div style={{ display: 'grid', gap: 10 }}>
              <input
                type="text"
                value={newCaptureText}
                onChange={(e) => setNewCaptureText(e.target.value)}
                placeholder="随手留一句话（例如：明天确认报价待办 / 华东客户商机线索）"
                aria-label="快速采集内容"
                style={{
                  minHeight: 44,
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border, #d8d5ce)',
                  background: 'transparent',
                }}
              />
              <input
                type="url"
                value={newCaptureLink}
                onChange={(e) => setNewCaptureLink(e.target.value)}
                placeholder="可选惰性链接（仅保存引用，不抓网页）"
                aria-label="惰性链接"
                style={{
                  minHeight: 44,
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border, #d8d5ce)',
                  background: 'transparent',
                }}
              />
              <div className="h wrap" style={{ gap: 8 }}>
                <Button
                  variant="primary"
                  style={{ minHeight: 44 }}
                  onClick={handleQuickCapture}
                  data-testid="p6-save-capture-btn"
                >
                  立即留存（不触发推理）
                </Button>
                <label
                  className="h"
                  style={{ gap: 6, fontSize: 13, alignItems: 'center', minHeight: 44 }}
                >
                  <input
                    type="checkbox"
                    checked={modelAuthGranted}
                    onChange={(e) => setModelAuthGranted(e.target.checked)}
                    data-testid="p6-model-auth-checkbox"
                  />
                  <span>单独授予 Bot 分类与当前项目受限记忆许可</span>
                </label>
                <Button
                  style={{ minHeight: 44 }}
                  onClick={handleBotClassifyAll}
                  data-testid="p6-bot-classify-btn"
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>让 Bot 预分类（可撤销）</span>
                </Button>
              </div>
            </div>
          </Card>

          <Card
            title="US-144 预分类清单、疑似重复提示与一键撤销"
            subtitle="归属不明留在待分类 · 商机仅作线索候选"
          >
            <div style={{ display: 'grid', gap: 10 }}>
              {captures.map((cap) => (
                <div
                  key={cap.captureId}
                  data-testid={`capture-card-${cap.captureId}`}
                  className="tile"
                  style={{ padding: '12px 14px', display: 'grid', gap: 8 }}
                >
                  <div className="between">
                    <strong>{cap.rawContent}</strong>
                    <small className="mono">
                      {cap.sourceSurface} · {cap.capturedAt}
                    </small>
                  </div>
                  <div className="h wrap" style={{ gap: 6 }}>
                    <Badge
                      tone={
                        cap.status === 'confirmed'
                          ? 'good'
                          : cap.status === 'undone'
                            ? 'warn'
                            : 'info'
                      }
                    >
                      状态：{cap.status}
                    </Badge>
                    <Badge tone="neutral">
                      {CAPTURE_CATEGORY_LABELS[cap.suggestedCategory]}
                    </Badge>
                    {cap.duplicateGroupTag && (
                      <Badge tone="warn">{cap.duplicateGroupTag}</Badge>
                    )}
                    {cap.lazyLinkUrl && (
                      <Badge tone="neutral">
                        <Link2 size={12} aria-hidden="true" />
                        <span>惰性引用（0 抓取）：{cap.lazyLinkUrl}</span>
                      </Badge>
                    )}
                  </div>
                  <div className="mono" style={{ fontSize: 12 }}>
                    位置：{cap.storageLocation} · 撤销令牌：{cap.undoToken}
                  </div>
                  <div className="h wrap" style={{ gap: 8 }}>
                    <Button
                      style={{ minHeight: 44 }}
                      onClick={() => handleUndoCapture(cap.captureId)}
                    >
                      <RotateCcw size={14} aria-hidden="true" />
                      <span>撤销分类恢复原状</span>
                    </Button>
                    {cap.suggestedCategory === 'opportunity_note' && !cap.handedTo03 && (
                      <Button
                        variant="primary"
                        style={{ minHeight: 44 }}
                        onClick={() => handleHandoffLead03(cap.captureId)}
                      >
                        显式交给 03 商机查证
                      </Button>
                    )}
                    {cap.handedTo03 && (
                      <Badge tone="good">已人工转交 03 商机查证</Badge>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

      {activeTab === 'opt_morning' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <Card
            title="US-116 早上接班 · 昨日结论只读核实"
            subtitle="不改源 · 不启外部任务 · 冲突项支持指定补证人与复查日"
          >
            <div style={{ display: 'grid', gap: 10 }}>
              {conclusions.map((c) => (
                <div
                  key={c.conclusionId}
                  className="tile"
                  style={{ padding: '12px 14px', display: 'grid', gap: 8 }}
                >
                  <div className="between">
                    <strong>{c.title}</strong>
                    <small className="mono">
                      {c.sourceVersionRef} → {c.currentVersionRef}
                    </small>
                  </div>
                  <div className="h wrap" style={{ gap: 6 }}>
                    <Badge
                      tone={
                        c.status === 'confirmed' ? 'good' : 'warn'
                      }
                    >
                      {c.status === 'confirmed' ? '已核实一致' : '冲突待核'}
                    </Badge>
                    {c.assigneeLabel && (
                      <Badge tone="info">
                        补证人：{c.assigneeLabel} · 复查日：{c.reviewDate}
                      </Badge>
                    )}
                  </div>
                  <p style={{ fontSize: 13, margin: 0 }}>{c.yesterdayJudgment}</p>
                  <div className="notice soft" style={{ fontSize: 13 }}>
                    {c.currentEvidence}
                  </div>
                  {c.status === 'conflict_needs_verification' && (
                    <div>
                      <Button
                        variant="primary"
                        style={{ minHeight: 44 }}
                        onClick={() => handleAssignConflict(c.conclusionId)}
                      >
                        指定补证人与复查日
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </Card>

          <Card
            title="US-117 多项目今日排序视图（0 次 Agent 启动）"
            subtitle="甲、丙进今日清单 · 乙单列等谁与复查时间 · 原项目记录不变"
          >
            <div style={{ display: 'grid', gap: 10 }}>
              <div>
                <Button style={{ minHeight: 44 }} onClick={handleSwapTodayOrder}>
                  <ListOrdered size={14} aria-hidden="true" />
                  <span>调整今日顺序（不启动 Agent）</span>
                </Button>
              </div>
              {priorities.map((p, idx) => (
                <div
                  key={p.itemId}
                  className="tile"
                  style={{ padding: '12px 14px', display: 'grid', gap: 6 }}
                >
                  <div className="between">
                    <strong>
                      {p.bucket === 'today' ? `#${idx + 1} ` : '[等待] '}
                      {p.title}
                    </strong>
                    <small>{p.projectName}</small>
                  </div>
                  <div className="h wrap" style={{ gap: 6 }}>
                    <Badge tone={p.bucket === 'today' ? 'good' : 'warn'}>
                      {p.bucket === 'today' ? '今日清单' : '等待外部确认'}
                    </Badge>
                    {p.waitingOn && (
                      <Badge tone="neutral">等谁：{p.waitingOn}</Badge>
                    )}
                    {p.nextReviewAt && (
                      <Badge tone="info">复查时间：{p.nextReviewAt}</Badge>
                    )}
                  </div>
                  <p style={{ fontSize: 13, margin: 0 }}>{p.rationale}</p>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
