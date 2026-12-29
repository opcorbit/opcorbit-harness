export type InboxCategory = 'approval' | 'risk_revoke' | 'general';

export type InboxTriageFilter = 'all_pending' | 'approval' | 'risk_revoke' | 'read';

type InboxReadReceipt =
  | { read: false; readAt: null }
  | { read: true; readAt: string };

export type InboxProjectionItem = InboxReadReceipt & {
  itemId: string;
  tenantId: string;
  opportunityId: string;
  sourceRef: string;
  changeVersion: number;
  category: InboxCategory;
  title: string;
  summary: string;
  deepLinkHref: string;
  deepLinkLabel: string;
  requiresFormalDecision: boolean;
  approvalState: 'pending_decision' | 'risk_notice' | 'completed_by_peer';
  updatedAt: string;
  restrictedToAuthorizedCaller: true;
};

export interface InboxProjectionState {
  tenantId: string;
  callerActorId: string;
  policyEpoch: number;
  controlEpoch: number;
  projectionScope: 'caller_authorized_only';
  items: InboxProjectionItem[];
  revokedCleared: boolean;
  lastSyncNotice: string | null;
}

/**
 * Authorized-only projection items for approver_a on proj_synth_pilot_a.
 * Strictly excludes hidden dependent items (rel_alpha_hidden_002) and
 * unauthorized Opportunity B (opp_beta_002) per G05.
 */
export function createInitialInboxState(): InboxProjectionState {
  return {
    tenantId: 'tenant_synth_001',
    callerActorId: 'approver_a',
    policyEpoch: 2,
    controlEpoch: 4,
    projectionScope: 'caller_authorized_only',
    revokedCleared: false,
    lastSyncNotice: null,
    items: [
      {
        itemId: 'inb_alpha_quote_conflict',
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_alpha_001',
        sourceRef: 'opp_alpha_001#conf_alpha_quote',
        changeVersion: 3,
        category: 'approval',
        title: '合成商机 A 报价 V1/V2 冲突待拍板（18.8 万 vs 24.6 万）',
        summary:
          '缺少实际买单人预算签字依据，03→04 三字段放行处于阻断状态；请在工作项内完成正式决定，收件箱已读不代签。',
        deepLinkHref: '/workboard',
        deepLinkLabel: '前往工作项看板拍板',
        requiresFormalDecision: true,
        approvalState: 'pending_decision',
        read: false,
        readAt: null,
        updatedAt: '2026-12-27T09:10:00.000Z',
        restrictedToAuthorizedCaller: true,
      },
      {
        itemId: 'inb_alpha_c02_manual_close',
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_alpha_001',
        sourceRef: 'wi_alpha_q1_001#node_branch_03',
        changeVersion: 4,
        category: 'risk_revoke',
        title: '远端调用超时挂起 · 需负责人评估 C02 人工结案',
        summary:
          '分支 node_branch_03 处于 pending_remote_unknown，已锁定预占 ¥46.00 并禁止自动释放，请核实是否执行人工结案并局部解冻独立分支。',
        deepLinkHref: '/workboard',
        deepLinkLabel: '前往工作项处理 C02',
        requiresFormalDecision: true,
        approvalState: 'pending_decision',
        read: false,
        readAt: null,
        updatedAt: '2026-12-27T09:24:00.000Z',
        restrictedToAuthorizedCaller: true,
      },
      {
        itemId: 'inb_alpha_blind_review',
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_alpha_001',
        sourceRef: 'rel_alpha_visible_001#v1',
        changeVersion: 2,
        category: 'approval',
        title: '04 内部单页盲审提醒（独立复核人 reviewer_b）',
        summary:
          '仅展示当前身份获准可见的放行单 rel_alpha_visible_001；职责分离校验已激活，收件箱阅读不会改变审批结论。',
        deepLinkHref: '/workboard',
        deepLinkLabel: '查看盲审节点',
        requiresFormalDecision: true,
        approvalState: 'pending_decision',
        read: false,
        readAt: null,
        updatedAt: '2026-12-27T08:45:00.000Z',
        restrictedToAuthorizedCaller: true,
      },
      {
        itemId: 'inb_alpha_device_gap',
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_alpha_001',
        sourceRef: 'opp_alpha_001#ev_alpha_device_test',
        changeVersion: 1,
        category: 'risk_revoke',
        title: '测试样机边界提醒：禁止向客户虚构吞吐承诺',
        summary:
          '当前仅有内部实验室 1 台测试样机登记，无客户签收与并发实测凭证；已自动拦截对外承诺草稿。',
        deepLinkHref: '/',
        deepLinkLabel: '回到工作区核对证据',
        requiresFormalDecision: false,
        approvalState: 'risk_notice',
        read: true,
        readAt: '2026-12-27T08:30:00.000Z',
        updatedAt: '2026-12-27T08:20:00.000Z',
        restrictedToAuthorizedCaller: true,
      },
    ],
  };
}

export function filterInboxItems(
  items: readonly InboxProjectionItem[],
  filter: InboxTriageFilter,
): InboxProjectionItem[] {
  if (filter === 'read') {
    return items.filter((item) => item.read);
  }
  const pending = items.filter((item) => !item.read);
  if (filter === 'all_pending') return pending;
  if (filter === 'approval') {
    return pending.filter((item) => item.category === 'approval');
  }
  return pending.filter((item) => item.category === 'risk_revoke');
}

/**
 * Invariant: Marking an inbox projection item as read NEVER approves or creates
 * a second authoritative decision.
 */
export function markInboxItemReadOnly(
  state: InboxProjectionState,
  itemId: string,
  nowIso: string = new Date().toISOString(),
): InboxProjectionState {
  if (state.revokedCleared) return state;

  const target = state.items.find((item) => item.itemId === itemId && !item.read);
  if (!target) return state;

  const readItem: InboxProjectionItem = { ...target, read: true, readAt: nowIso };
  return {
    ...state,
    items: state.items.map((item) => (item === target ? readItem : item)),
  };
}

/**
 * US-002: Project peer completion even when the caller has already read the item.
 */
export function applyPeerResolvedRefresh(
  state: InboxProjectionState,
): InboxProjectionState {
  if (state.revokedCleared) return state;

  const target = state.items.find((item) => item.itemId === 'inb_alpha_blind_review');
  if (target?.approvalState === 'completed_by_peer') return state;
  if (target?.approvalState !== 'pending_decision') {
    const lastSyncNotice = '投影已是最新（无新的他人先处理变更）。';
    return state.lastSyncNotice === lastSyncNotice ? state : { ...state, lastSyncNotice };
  }

  const completedItem: InboxProjectionItem = {
    ...target,
    read: true,
    readAt: target.readAt ?? new Date().toISOString(),
    approvalState: 'completed_by_peer',
    summary: `${target.summary}（同步提示：该项已由同行完成处理，待处理计数已自动刷新）`,
  };
  const pendingCountNotice = target.read
    ? '该项此前已读，当前授权待处理计数未变化'
    : '当前授权待处理计数已实时递减';
  return {
    ...state,
    items: state.items.map((item) => (item === target ? completedItem : item)),
    lastSyncNotice: `已按权威变化投影刷新：同行先处理 1 项待办，${pendingCountNotice}（US-002）。`,
  };
}

/**
 * G05 Revocation screen-clear: drop all restricted items & hide counts immediately.
 */
export function clearInboxOnRevocation(
  state: InboxProjectionState,
): InboxProjectionState {
  return {
    ...state,
    controlEpoch: state.controlEpoch + 1,
    items: [],
    revokedCleared: true,
    lastSyncNotice: null,
  };
}
