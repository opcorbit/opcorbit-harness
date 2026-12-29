import { z } from 'zod';
import type {
  InboxActionKind,
  InboxApprovalItem,
} from '../data/synthetic-fixtures';
import {
  createOperationId,
  opcorbitMobileFetch,
  type MobileAuthStatus,
} from './api';
import {
  F07_OFFLINE_APPROVAL_REJECTED_TEXT,
  evaluateOfflineGuard,
  isValidSha256Hex,
  markVersionSyncStaleOffline,
  type GuardedActionKind,
  type OfflineGuardState,
  type TargetRehydrateRequirement,
} from './offline-guard';
import { defaultScopedCache, type ScopedCacheStore } from './scoped-cache';

const RawServerResponseSchema = z.record(z.string(), z.unknown());

const DRAFT_ID_RE = /^drf_[a-z0-9_-]+$/;
const RELEASE_ID_RE = /^rel_[a-z0-9_-]+$/;
const INBOX_READ_PATH_RE = /\/inbox\/[^/]+\/read(?:\?.*)?$/i;

// Codex P2-02 + Grok P2-4: Unknown-outcome idempotency key reuse cache for Mobile actions
const pendingMobileActionKeys = new Map<
  string,
  { opId: string; idempotencyKey: string }
>();

export function clearPendingMobileIdempotencyKeys(): void {
  pendingMobileActionKeys.clear();
}

function acquireMobileActionKey(
  cacheKey: string,
  prefix: string,
): { opId: string; idempotencyKey: string } {
  const existing = pendingMobileActionKeys.get(cacheKey);
  if (existing) return existing;
  const opId = createOperationId(prefix);
  const fresh = { opId, idempotencyKey: `idem_${opId}` };
  pendingMobileActionKeys.set(cacheKey, fresh);
  return fresh;
}

function isUnknownMobileOutcome(status: number, ok: boolean): boolean {
  if (ok) return false;
  return status === 0 || status >= 500;
}

export interface ConfirmationStepPayload {
  confirmationId: string;
  actorId: string;
  stage: 1 | 2;
  actionSummary: string;
  confirmedAt: string;
}

export interface TwoStageConfirmationBundle {
  stage1Confirmation: ConfirmationStepPayload;
  stage2Confirmation: ConfirmationStepPayload;
  smeSinglePersonModeEnabled?: boolean;
  requestSinglePersonSelfReview?: boolean;
  singlePersonModeOptInAt?: string | null;
}

export interface ReleaseChecklistPayload {
  serviceNameApproved: boolean;
  requiredInputsApproved: boolean;
  deliverableScopeApproved: boolean;
  expiresAtReviewed: boolean;
}

export interface GuardedInboxActionParams {
  itemId: string;
  items: InboxApprovalItem[];
  guardState: OfflineGuardState;
  authStatus: MobileAuthStatus;
  sessionToken: string | null;
  baseUrl: string;
  actorId: string;
  /** Optional explicit override to run read-only receipt (`mark_read`) on any inbox item */
  actionOverride?: InboxActionKind;
  /** Required for approve / release / submit_review */
  confirmation?: TwoStageConfirmationBundle;
  /** Required checklist for 03->04 release issuance */
  releaseChecklist?: ReleaseChecklistPayload;
  /** Device identifier for dual-device review decisions (/api/v1/devices/decisions) */
  deviceId?: string;
  /** Optional abort signal bound to active session request generation */
  signal?: AbortSignal;
  cacheStore?: ScopedCacheStore;
  fetchImpl?: typeof fetch;
}

export interface GuardedInboxActionOutcome {
  ok: boolean;
  approved: boolean;
  readMarked: boolean;
  status: number;
  message: string;
  operationId: string | null;
  receiptId: string | null;
  decisionId?: string | null;
  resourceId?: string | null;
  routePath: string | null;
  items: InboxApprovalItem[];
  nextGuardState: OfflineGuardState;
  revoked: boolean;
}

export interface ReceiptValidationResult {
  valid: boolean;
  receiptId: string | null;
  decisionId?: string | null;
  resourceId?: string | null;
  reason: string;
}

/**
 * Detects any `/inbox/:id/read` route. Used as a client-side hard invariant to
 * guarantee that `/read` can NEVER transition any item to `approved: true`.
 */
export function isInboxReadPath(path: string): boolean {
  return INBOX_READ_PATH_RE.test(path);
}

function deliverableApprovalPath(draftId: string): string {
  return `/api/v1/deliverables/${encodeURIComponent(draftId)}/approve`;
}

/**
 * Strictly separates the 3 action classes & their authoritative backend routes:
 * 1. `mark_read`     -> POST /api/v1/inbox/:inboxId/read          (read-only, NEVER approves)
 * 2. `submit_review` -> POST /api/v1/devices/decisions            (dual-device review decision)
 * 3. `approve`       -> POST /api/v1/deliverables/:draftId/approve (formal deliverable approval)
 * 4. `release`       -> POST /api/v1/releases                      (formal 03->04 stage release)
 */
export function resolveActionRoute(
  item: InboxApprovalItem,
  actionKind: InboxActionKind,
): { ok: true; path: string } | { ok: false; message: string } {
  switch (actionKind) {
    case 'mark_read': {
      const inboxId = item.inboxId?.trim();
      if (!inboxId || inboxId.length < 3) {
        return {
          ok: false,
          message: '缺少合法的收件箱业务 ID（inboxId），无法执行已读回执。',
        };
      }
      return {
        ok: true,
        path: `/api/v1/inbox/${encodeURIComponent(inboxId)}/read`,
      };
    }
    case 'approve': {
      const draftId = item.targetDraftId?.trim();
      if (!draftId || !DRAFT_ID_RE.test(draftId)) {
        return {
          ok: false,
          message:
            '缺少合法的交付件草稿 ID（须匹配 drf_*），严禁向非交付件或 /read 接口提交核准。',
        };
      }
      return {
        ok: true,
        path: deliverableApprovalPath(draftId),
      };
    }
    case 'release': {
      if (!item.projectId?.trim() || !item.opportunityId?.trim()) {
        return {
          ok: false,
          message: '缺少 projectId 或 opportunityId，禁止发起 03→04 放行。',
        };
      }
      return {
        ok: true,
        path: '/api/v1/releases',
      };
    }
    case 'submit_review': {
      const resourceId = (item.targetDraftId ?? item.targetWorkItemId)?.trim();
      if (!resourceId || resourceId.length < 4) {
        return {
          ok: false,
          message:
            '缺少合法的目标复核资源 ID（targetDraftId / targetWorkItemId），禁止向 /read 提交复核。',
        };
      }
      return {
        ok: true,
        path: '/api/v1/devices/decisions',
      };
    }
  }
}

export function buildTargetRehydrateRequirement(
  item: InboxApprovalItem,
  actionKind: Exclude<InboxActionKind, 'mark_read'>,
): TargetRehydrateRequirement | null {
  if (actionKind === 'approve') {
    const draftId = item.targetDraftId?.trim();
    if (!draftId) return null;
    return {
      targetId: draftId,
      targetKind: 'deliverable_draft',
      projectId: item.projectId,
      expectedVersion: item.draftVersion ?? item.version,
      expectedRenderedSha256: item.expectedRenderedSha256 ?? null,
      expectedPolicyEpoch: item.policyEpoch,
      expectedControlEpoch: item.controlEpoch,
      requiredAction: 'approve_internal_only',
    };
  }
  if (actionKind === 'submit_review') {
    const targetId = (item.targetDraftId ?? item.targetWorkItemId)?.trim();
    if (!targetId) return null;
    const targetKind = item.targetDraftId ? 'deliverable_draft' : 'work_item';
    return {
      targetId,
      targetKind,
      projectId: item.projectId,
      expectedVersion: item.draftVersion ?? item.version,
      expectedRenderedSha256:
        targetKind === 'deliverable_draft'
          ? (item.expectedRenderedSha256 ?? null)
          : null,
      expectedPolicyEpoch: item.policyEpoch,
      expectedControlEpoch: item.controlEpoch,
    };
  }
  return {
    targetId: item.opportunityId,
    targetKind: 'opportunity',
    projectId: item.projectId,
    expectedVersion: item.version,
    expectedPolicyEpoch: item.policyEpoch,
    expectedControlEpoch: item.controlEpoch,
  };
}

export function validateTwoStageConfirmation(
  bundle: TwoStageConfirmationBundle | undefined,
): { ok: true; value: TwoStageConfirmationBundle } | { ok: false; message: string } {
  if (!bundle) {
    return {
      ok: false,
      message:
        '缺少两阶段顺序人工确认凭证（stage1Confirmation / stage2Confirmation），严禁单步直接提交审批。',
    };
  }
  const { stage1Confirmation: s1, stage2Confirmation: s2 } = bundle;
  if (s1.stage !== 1 || s2.stage !== 2) {
    return {
      ok: false,
      message: '确认阶段编号无效：必须依次为 stage=1 与 stage=2。',
    };
  }
  if (
    s1.confirmationId.trim().length < 3 ||
    s2.confirmationId.trim().length < 3 ||
    s1.confirmationId.trim() === s2.confirmationId.trim()
  ) {
    return {
      ok: false,
      message: '两阶段确认必须持有两个互异的 confirmationId。',
    };
  }
  if (s1.actorId.trim().length < 3 || s2.actorId.trim().length < 3) {
    return {
      ok: false,
      message: '两阶段确认必须绑定有效的 actorId。',
    };
  }
  if (!s1.actionSummary.trim() || !s2.actionSummary.trim()) {
    return {
      ok: false,
      message: '两阶段确认摘要（actionSummary）不能为空。',
    };
  }
  const t1 = Date.parse(s1.confirmedAt);
  const t2 = Date.parse(s2.confirmedAt);
  if (!Number.isFinite(t1) || !Number.isFinite(t2) || !(t2 > t1)) {
    return {
      ok: false,
      message: '第二阶段确认时间必须严格晚于第一阶段确认时间。',
    };
  }
  if (bundle.requestSinglePersonSelfReview && !bundle.singlePersonModeOptInAt) {
    return {
      ok: false,
      message: '小微单人自审模式必须提供显式开启时间（singlePersonModeOptInAt）。',
    };
  }
  return { ok: true, value: bundle };
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

/**
 * R0-02 Client Hard Invariant Receipt Validator:
 * - NEVER approves any `/read` route or `readDoesNotClose: true` payload.
 * - STRICTLY rejects ANY response where `approvalSigned !== true` (including `false`,
 *   `undefined`, `null`, or non-boolean values).
 * - STRICTLY rejects ANY response missing a server-persisted receipt matching the
 *   requested action & target digest/ID (`deliverable.approvalDecision.decisionId`,
 *   `release.record.releaseId`, or `decision.decisionId` with `committed: true`).
 */
export function validateServerApprovalReceipt(params: {
  actionKind: Exclude<InboxActionKind, 'mark_read'>;
  routePath: string;
  payload: Record<string, unknown>;
  expectedProjectId: string;
  expectedOpportunityId: string;
  expectedDraftId?: string;
  expectedVersion: number;
  expectedRenderedSha256?: string;
}): ReceiptValidationResult {
  if (isInboxReadPath(params.routePath)) {
    return {
      valid: false,
      receiptId: null,
      reason: '客户端红线阻断：/read 接口严禁改写审批状态（已读不代签）。',
    };
  }

  const root = params.payload;
  const data = asRecord(root.data) ?? root;
  const itemObj = asRecord(data.item);

  if (data.readDoesNotClose === true || root.readDoesNotClose === true) {
    return {
      valid: false,
      receiptId: null,
      reason: '服务端返回只读回执（readDoesNotClose=true），严禁置为已批准。',
    };
  }

  if (
    root.approvalSigned === false ||
    data.approvalSigned === false ||
    itemObj?.approvalSigned === false
  ) {
    return {
      valid: false,
      receiptId: null,
      reason: '服务端返回 approvalSigned=false，客户端严格保持未批准状态。',
    };
  }

  const explicitSigned =
    data.approvalSigned === true || root.approvalSigned === true;
  if (!explicitSigned) {
    return {
      valid: false,
      receiptId: null,
      reason:
        '服务端响应缺少 approvalSigned=true 权威签认标志，严禁将客户端状态置为已批准。',
    };
  }

  // Codex P1-05: Strictly require canonical `data.serverReceipt.receiptId` (no legacy `approvalReceipt` alias!)
  const serverReceiptObj = asRecord(data.serverReceipt);
  const serverReceiptId =
    typeof serverReceiptObj?.receiptId === 'string' &&
    serverReceiptObj.receiptId.trim().length >= 6
      ? serverReceiptObj.receiptId.trim()
      : null;

  if (!serverReceiptId) {
    return {
      valid: false,
      receiptId: null,
      reason:
        '服务端响应缺少持久化 serverReceipt.receiptId，严禁用 legacy 字段、decisionId 或 resourceId 冒充回执。',
    };
  }

  if (params.actionKind === 'approve') {
    const deliverable = asRecord(data.deliverable);
    const record = asRecord(deliverable?.record);
    const decision = asRecord(deliverable?.approvalDecision);
    const decisionId =
      typeof decision?.decisionId === 'string' &&
      decision.decisionId.trim().length >= 3
        ? decision.decisionId.trim()
        : null;

    if (!record || !decision || !decisionId) {
      return {
        valid: false,
        receiptId: null,
        reason:
          '服务端响应缺少持久化交付件核准回执（deliverable.approvalDecision.decisionId），拒绝标记已批准。',
      };
    }
    if (
      typeof decision.receiptId !== 'string' ||
      decision.receiptId.trim() !== serverReceiptId
    ) {
      return {
        valid: false,
        receiptId: null,
        reason:
          '服务端 deliverable.approvalDecision.receiptId 缺失或与 serverReceipt.receiptId 不一致，拒绝标记已批准。',
      };
    }
    if (record.status !== 'approved_internal_only') {
      return {
        valid: false,
        receiptId: null,
        reason: `服务端交付件状态为 ${String(record.status)}（非 approved_internal_only），拒绝标记已批准。`,
      };
    }
    const draftId = record.draftId;
    if (
      typeof draftId !== 'string' ||
      !DRAFT_ID_RE.test(draftId) ||
      params.routePath !== deliverableApprovalPath(draftId) ||
      (params.expectedDraftId !== undefined && draftId !== params.expectedDraftId)
    ) {
      return {
        valid: false,
        receiptId: null,
        reason: '核准路由、服务端回执草稿 ID 与提交目标不匹配，拒绝标记已批准。',
      };
    }
    if (record.projectId !== params.expectedProjectId) {
      return {
        valid: false,
        receiptId: null,
        reason: '服务端回执 projectId 与目标项目不一致，拒绝标记已批准。',
      };
    }
    // Compact responses can omit redundant fields. Any supplied copy must match.
    if (
      record.opportunityId !== undefined &&
      record.opportunityId !== params.expectedOpportunityId
    ) {
      return {
        valid: false,
        receiptId: null,
        reason: '服务端回执 opportunityId 与目标机会不一致，拒绝标记已批准。',
      };
    }
    const { expectedVersion, expectedRenderedSha256 } = params;
    if (
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 1 ||
      decision.approvedVersion !== expectedVersion ||
      (record.version !== undefined && record.version !== expectedVersion)
    ) {
      return {
        valid: false,
        receiptId: null,
        reason: `服务端核准版本与提交版本 v${expectedVersion} 不一致，拒绝标记已批准。`,
      };
    }

    const receiptSha = decision.approvedRenderedSha256 ?? record.renderedSha256;
    if (
      (receiptSha !== undefined && typeof receiptSha !== 'string') ||
      (expectedRenderedSha256 !== undefined && receiptSha !== expectedRenderedSha256) ||
      (record.renderedSha256 !== undefined && record.renderedSha256 !== receiptSha) ||
      (decision.approvedRenderedSha256 !== undefined &&
        decision.approvedRenderedSha256 !== receiptSha)
    ) {
      return {
        valid: false,
        receiptId: null,
        reason:
          '服务端回执渲染摘要（renderedSha256）与提交目标不一致，拒绝标记已批准。',
      };
    }

    const receiptTarget = {
      resourceType: 'deliverable_draft',
      resourceId: draftId,
      projectId: params.expectedProjectId,
      opportunityId: params.expectedOpportunityId,
      version: expectedVersion,
      expectedRenderedSha256: receiptSha,
    };
    for (const receipt of [serverReceiptObj, asRecord(data.approvalReceipt)]) {
      if (!receipt) continue;
      if (
        (receipt.receiptId !== undefined &&
          (typeof receipt.receiptId !== 'string' ||
            receipt.receiptId.trim() !== serverReceiptId)) ||
        Object.entries(receiptTarget).some(
          ([key, value]) => receipt[key] !== undefined && receipt[key] !== value,
        )
      ) {
        return {
          valid: false,
          receiptId: null,
          reason: '服务端持久化回执与本次交付件核准目标不一致，拒绝标记已批准。',
        };
      }
    }
    return {
      valid: true,
      receiptId: serverReceiptId,
      decisionId,
      resourceId: draftId,
      reason: 'verified_deliverable_approval',
    };
  }

  if (params.actionKind === 'release') {
    const release = asRecord(data.release);
    const record = asRecord(release?.record);
    const releaseId =
      typeof record?.releaseId === 'string' &&
      RELEASE_ID_RE.test(record.releaseId)
        ? record.releaseId
        : null;
    if (!record || !releaseId) {
      return {
        valid: false,
        receiptId: null,
        reason:
          '服务端响应缺少持久化 03→04 放行许可回执（release.record.releaseId），拒绝标记已放行。',
      };
    }
    const releaseServerReceiptId =
      typeof release?.serverReceiptId === 'string'
        ? release.serverReceiptId.trim()
        : null;
    if (
      !/^rel_rcpt_/.test(serverReceiptId) ||
      !releaseServerReceiptId ||
      releaseServerReceiptId !== serverReceiptId
    ) {
      return {
        valid: false,
        receiptId: null,
        reason:
          '服务端放行许可 release.serverReceiptId 缺失或与 serverReceipt.receiptId 不一致，拒绝标记已放行。',
      };
    }
    if (record.status !== 'active') {
      return {
        valid: false,
        receiptId: null,
        reason: `服务端放行许可状态为 ${String(record.status)}（非 active），拒绝标记已放行。`,
      };
    }
    if (
      typeof record.projectId === 'string' &&
      record.projectId !== params.expectedProjectId
    ) {
      return {
        valid: false,
        receiptId: null,
        reason: '服务端放行回执 projectId 不匹配，拒绝标记已放行。',
      };
    }
    if (
      typeof record.opportunityId === 'string' &&
      record.opportunityId !== params.expectedOpportunityId
    ) {
      return {
        valid: false,
        receiptId: null,
        reason: '服务端放行回执 opportunityId 不匹配，拒绝标记已放行。',
      };
    }
    return {
      valid: true,
      receiptId: serverReceiptId,
      decisionId: null,
      resourceId: releaseId,
      reason: 'verified_stage04_release',
    };
  }

  // submit_review -> POST /api/v1/devices/decisions
  const decision = asRecord(data.decision);
  const resource = asRecord(data.resource);
  const decisionId =
    typeof decision?.decisionId === 'string' &&
    decision.decisionId.trim().length >= 3
      ? decision.decisionId.trim()
      : null;

  if (data.committed !== true || !decisionId || !resource) {
    return {
      valid: false,
      receiptId: null,
      reason:
        '服务端双端决议回执缺失（committed !== true 或缺少 decision.decisionId），拒绝标记已批准。',
    };
  }
  if (!/^dec_rcpt_/.test(serverReceiptId)) {
    return {
      valid: false,
      receiptId: null,
      reason:
        '服务端双端决议 serverReceipt.receiptId 格式非法（须匹配 dec_rcpt_*），拒绝标记已批准。',
    };
  }
  if (resource.status !== 'approved') {
    return {
      valid: false,
      receiptId: null,
      reason: `服务端决议资源状态为 ${String(resource.status)}（非 approved），拒绝标记已批准。`,
    };
  }
  if (
    params.expectedDraftId &&
    typeof resource.resourceId === 'string' &&
    resource.resourceId !== params.expectedDraftId
  ) {
    return {
      valid: false,
      receiptId: null,
      reason: '服务端决议回执 resourceId 不匹配，拒绝标记已批准。',
    };
  }
  return {
    valid: true,
    receiptId: serverReceiptId,
    decisionId,
    resourceId:
      typeof resource.resourceId === 'string' ? resource.resourceId : null,
    reason: 'verified_dual_device_decision',
  };
}

/**
 * Dedicated Read-Only Inbox Receipt Executor (`POST /api/v1/inbox/:inboxId/read`).
 * HARD INVARIANT: NEVER returns `approved: true` and NEVER mutates `item.status`
 * to `'approved'` — marks ONLY `isRead: true` ("已读不代签").
 */
export async function executeInboxReadAction(
  params: Omit<
    GuardedInboxActionParams,
    'actionOverride' | 'confirmation' | 'releaseChecklist'
  >,
): Promise<GuardedInboxActionOutcome> {
  const target = params.items.find((i) => i.id === params.itemId);
  if (!target) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 404,
      message: 'Resource not found (404)',
      operationId: null,
      receiptId: null,
      routePath: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  const route = resolveActionRoute(target, 'mark_read');
  if (!route.ok) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 422,
      message: route.message,
      operationId: null,
      receiptId: null,
      routePath: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  const token = params.sessionToken?.trim();
  if (params.authStatus !== 'AUTHENTICATED' || !token) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 401,
      message: '未完成服务端认证，无法提交已读回执。',
      operationId: null,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  // P1-2: Strictly use independent inboxSourceVersion (never target draftVersion!)
  const inboxSourceVersion = target.inboxSourceVersion ?? target.version;
  // Codex P2-02 + Grok P2-4: Reuse exact (opId, idempotencyKey) across unknown-outcome retries
  const readRetryKey = `mark_read:${target.inboxId}:v${inboxSourceVersion}:${target.controlEpoch}`;
  const { opId, idempotencyKey } = acquireMobileActionKey(
    readRetryKey,
    'op_read',
  );

  const res = await opcorbitMobileFetch(route.path, RawServerResponseSchema, {
    baseUrl: params.baseUrl,
    method: 'POST',
    sessionToken: token,
    ifMatchVersion: inboxSourceVersion,
    idempotencyKey,
    operationId: opId,
    signal: params.signal,
    cacheStore: params.cacheStore ?? defaultScopedCache,
    fetchImpl: params.fetchImpl,
    body: {
      operationId: opId,
      inboxId: target.inboxId,
      projectId: target.projectId,
      opportunityId: target.opportunityId,
      sourceVersion: inboxSourceVersion,
      policyEpoch: target.policyEpoch,
      controlEpoch: target.controlEpoch,
    },
  });

  if (!res.ok || res.status !== 200) {
    if (!isUnknownMobileOutcome(res.status, res.ok)) {
      pendingMobileActionKeys.delete(readRetryKey);
    }
    const isRevoked =
      !res.ok &&
      (res.status === 401 ||
        res.error.clearClientCache ||
        res.error.code === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
        res.error.code === 'CONTROL_EPOCH_STALE');
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: res.status,
      message: !res.ok
        ? `已读回执失败（HTTP ${res.status}：${res.error.message}）`
        : `已读回执返回非预期状态码 HTTP ${res.status}`,
      operationId: opId,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState: isRevoked
        ? markVersionSyncStaleOffline(params.guardState)
        : params.guardState,
      revoked: isRevoked,
    };
  }

  pendingMobileActionKeys.delete(readRetryKey);

  // Strictly mark ONLY isRead=true; NEVER alter item.status or return approved=true!
  const nextItems = params.items.map((item) =>
    item.id === params.itemId ? { ...item, isRead: true } : item,
  );

  return {
    ok: true,
    approved: false,
    readMarked: true,
    status: res.status,
    operationId: opId,
    receiptId: null,
    routePath: route.path,
    items: nextItems,
    nextGuardState: params.guardState,
    revoked: false,
    message:
      '已标记已读（已读不代签：approvalSigned=false，审批状态严格保持未批准）。',
  };
}

/**
 * R0-02 + F07 Hard Fail-Closed Inbox Approval / Release / Review Executor:
 * - Strictly separates `mark_read` (/inbox/:inboxId/read) from real approval
 *   mutations (/deliverables/:draftId/approve, /releases, /devices/decisions).
 * - Enforces F07 target-object rehydration parity (version, SHA-256 digest,
 *   project scope, policyEpoch, controlEpoch, and allowedActions) BEFORE network call.
 * - Requires complete server-mandated fields (projectId, expectedRenderedSha256,
 *   target draft version/epochs, and valid sequential two-stage confirmations).
 * - STRICTLY FORBIDS `approved: true` on any `/read` endpoint, any response with
 *   `approvalSigned !== true`, or any response missing a persisted server receipt.
 */
export async function executeGuardedInboxAction(
  params: GuardedInboxActionParams,
): Promise<GuardedInboxActionOutcome> {
  const target = params.items.find((i) => i.id === params.itemId);
  if (!target) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 404,
      message: 'Resource not found (404)',
      operationId: null,
      receiptId: null,
      routePath: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  const effectiveAction: InboxActionKind =
    params.actionOverride ?? target.actionKind;

  // Category 1: Read-only inbox receipt -> strictly routed to executeInboxReadAction, NEVER approves!
  if (effectiveAction === 'mark_read') {
    return executeInboxReadAction(params);
  }

  if (target.status === 'invalidated') {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 409,
      message: '该记录已因证据版本变更自动失效，禁止基于旧版本继续审批。',
      operationId: null,
      receiptId: null,
      routePath: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  if (effectiveAction === 'release' && target.requiresBuyerSignoff) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 422,
      message:
        '阻断项未关闭（缺少实际买单人预算签字），服务端 422 禁止 03→04 放行。',
      operationId: null,
      receiptId: null,
      routePath: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  // Validate route & target business IDs (and guarantee NEVER targeting /read)
  const route = resolveActionRoute(target, effectiveAction);
  if (!route.ok || isInboxReadPath(route.path)) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 422,
      message: route.ok
        ? '客户端红线阻断：审批动作严禁发往 /read 接口。'
        : route.message,
      operationId: null,
      receiptId: null,
      routePath: route.ok ? route.path : null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  // Validate required server fields BEFORE any network call
  if (!target.projectId || target.projectId.trim().length < 3) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 422,
      message: '缺少服务端必填字段 projectId，已阻断审批提交。',
      operationId: null,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  if (
    effectiveAction === 'approve' &&
    !isValidSha256Hex(target.expectedRenderedSha256)
  ) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 422,
      message:
        '缺少合法的 64 位 SHA-256 渲染摘要（expectedRenderedSha256），已阻断交付件核准。',
      operationId: null,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  if (
    effectiveAction === 'submit_review' &&
    target.targetDraftId &&
    !isValidSha256Hex(target.expectedRenderedSha256)
  ) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 422,
      message:
        '缺少合法的 64 位 SHA-256 渲染摘要（expectedRenderedSha256），已阻断草稿复核决议。',
      operationId: null,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  // F07 pre-flight offline / stale_offline / target-rehydrate hard lock
  const targetRequirement = buildTargetRehydrateRequirement(
    target,
    effectiveAction,
  );
  const guardedKind: GuardedActionKind = effectiveAction;
  const gate = evaluateOfflineGuard(
    params.guardState,
    guardedKind,
    targetRequirement ?? undefined,
  );
  if (!gate.allowed) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 503,
      message:
        gate.reasonCode === 'OFFLINE_HARD_BLOCKED' ||
        gate.reasonCode === 'STALE_OFFLINE_VERSION_LOCKED'
          ? F07_OFFLINE_APPROVAL_REJECTED_TEXT
          : (gate.bannerMessage ?? F07_OFFLINE_APPROVAL_REJECTED_TEXT),
      operationId: null,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  // P1-3: Require real server-signed Bearer sessionToken before any approval mutation
  const token = params.sessionToken?.trim();
  if (params.authStatus !== 'AUTHENTICATED' || !token) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 401,
      message: `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（当前状态：${params.authStatus}，请先完成服务端登录）`,
      operationId: null,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  // Validate mandatory sequential two-stage confirmation for all approval/release/review mutations
  const confCheck = validateTwoStageConfirmation(params.confirmation);
  if (!confCheck.ok) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: 422,
      message: confCheck.message,
      operationId: null,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  const targetVersion =
    effectiveAction === 'release'
      ? target.version
      : (target.draftVersion ?? target.version);
  // Codex P2-02 + Grok P2-4: Reuse exact (opId, idempotencyKey) across unknown-outcome retries
  const actionTargetId =
    effectiveAction === 'release'
      ? target.opportunityId
      : (target.targetDraftId ?? target.targetWorkItemId ?? target.id);
  const actionRetryKey = `${effectiveAction}:${actionTargetId}:v${targetVersion}:e${target.controlEpoch}:${target.expectedRenderedSha256 ?? ''}:${confCheck.value.stage1Confirmation.confirmationId}:${confCheck.value.stage2Confirmation.confirmationId}`;
  const { opId, idempotencyKey } = acquireMobileActionKey(
    actionRetryKey,
    'op_appr',
  );

  let requestBody: Record<string, unknown>;
  if (effectiveAction === 'approve') {
    requestBody = {
      operationId: opId,
      projectId: target.projectId,
      opportunityId: target.opportunityId,
      draftId: target.targetDraftId,
      expectedRenderedSha256: target.expectedRenderedSha256,
      ifMatchVersion: targetVersion,
      expectedPolicyEpoch: target.policyEpoch,
      policyEpoch: target.policyEpoch,
      expectedControlEpoch: target.controlEpoch,
      controlEpoch: target.controlEpoch,
      smeSinglePersonModeEnabled:
        confCheck.value.smeSinglePersonModeEnabled ?? false,
      requestSinglePersonSelfReview:
        confCheck.value.requestSinglePersonSelfReview ?? false,
      singlePersonModeOptInAt: confCheck.value.singlePersonModeOptInAt ?? null,
      stage1Confirmation: confCheck.value.stage1Confirmation,
      stage2Confirmation: confCheck.value.stage2Confirmation,
      externalSend: false,
    };
  } else if (effectiveAction === 'release') {
    if (
      !target.releaseFields ||
      !target.releaseFields.serviceName.trim() ||
      target.releaseFields.requiredInputs.length === 0 ||
      !target.releaseFields.deliverableScope.trim()
    ) {
      return {
        ok: false,
        approved: false,
        readMarked: false,
        status: 422,
        message: '缺少三字段放行清单（serviceName / requiredInputs / deliverableScope）。',
        operationId: null,
        receiptId: null,
        routePath: route.path,
        items: params.items,
        nextGuardState: params.guardState,
        revoked: false,
      };
    }
    const checklist: ReleaseChecklistPayload = params.releaseChecklist ?? {
      serviceNameApproved: true,
      requiredInputsApproved: true,
      deliverableScopeApproved: true,
      expiresAtReviewed: true,
    };
    if (
      !checklist.serviceNameApproved ||
      !checklist.requiredInputsApproved ||
      !checklist.deliverableScopeApproved ||
      !checklist.expiresAtReviewed
    ) {
      return {
        ok: false,
        approved: false,
        readMarked: false,
        status: 422,
        message: '必须逐项确认三字段及有效期复核清单后方可签发 03→04 放行许可。',
        operationId: null,
        receiptId: null,
        routePath: route.path,
        items: params.items,
        nextGuardState: params.guardState,
        revoked: false,
      };
    }
    const reviewerActorId =
      target.reviewerActorId ?? confCheck.value.stage2Confirmation.actorId;
    requestBody = {
      operationId: opId,
      projectId: target.projectId,
      opportunityId: target.opportunityId,
      issuer: 'main_ts_control_plane',
      fields: target.releaseFields,
      checklist,
      purpose: 'release_issue_03_to_04',
      expectedEvidenceVersion: targetVersion,
      expectedPolicyEpoch: target.policyEpoch,
      policyEpoch: target.policyEpoch,
      expectedControlEpoch: target.controlEpoch,
      controlEpoch: target.controlEpoch,
      reviewerActorId,
      smeSinglePersonModeEnabled:
        confCheck.value.smeSinglePersonModeEnabled ?? false,
      requestSinglePersonSelfReview:
        confCheck.value.requestSinglePersonSelfReview ?? false,
      singlePersonModeOptInAt: confCheck.value.singlePersonModeOptInAt ?? null,
      stage1Confirmation: confCheck.value.stage1Confirmation,
      stage2Confirmation: confCheck.value.stage2Confirmation,
    };
  } else {
    // submit_review -> POST /api/v1/devices/decisions
    const resourceId = (target.targetDraftId ?? target.targetWorkItemId)!;
    const resourceType =
      target.targetResourceType ??
      (target.targetDraftId ? 'deliverable_draft' : 'work_item');
    requestBody = {
      kind: 'decision',
      resourceType,
      resourceId,
      projectId: target.projectId,
      opportunityId: target.opportunityId,
      action: 'approve',
      deviceId: params.deviceId?.trim() || 'ios_mobile_rn_client',
      operationId: opId,
      expectedIfMatchVersion: targetVersion,
      expectedPolicyEpoch: target.policyEpoch,
      expectedControlEpoch: target.controlEpoch,
      expectedRenderedSha256: target.expectedRenderedSha256,
      stage1Confirmation: confCheck.value.stage1Confirmation,
      stage2Confirmation: confCheck.value.stage2Confirmation,
    };
  }

  const res = await opcorbitMobileFetch(route.path, RawServerResponseSchema, {
    baseUrl: params.baseUrl,
    method: 'POST',
    sessionToken: token,
    ifMatchVersion: targetVersion,
    idempotencyKey,
    operationId: opId,
    guardedAction: guardedKind,
    offlineGuardState: params.guardState,
    targetRequirement: targetRequirement ?? undefined,
    signal: params.signal,
    cacheStore: params.cacheStore ?? defaultScopedCache,
    fetchImpl: params.fetchImpl,
    body: requestBody,
  });

  // Strict HTTP status check
  if (!res.ok || (res.status !== 200 && res.status !== 201)) {
    if (!isUnknownMobileOutcome(res.status, res.ok)) {
      pendingMobileActionKeys.delete(actionRetryKey);
    }
    const isOfflineOrServerUnavailable =
      !res.ok &&
      (res.status === 503 ||
        res.status >= 500 ||
        res.error.code === 'OFFLINE_APPROVAL_BLOCKED' ||
        res.error.code === 'CHANNEL_UNAVAILABLE_NO_FALLBACK');

    const isRevoked =
      !res.ok &&
      (res.status === 401 ||
        res.error.clearClientCache ||
        res.error.code === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
        res.error.code === 'CONTROL_EPOCH_STALE');

    const nextGuardState = isOfflineOrServerUnavailable
      ? markVersionSyncStaleOffline(params.guardState)
      : params.guardState;

    const message = isOfflineOrServerUnavailable
      ? F07_OFFLINE_APPROVAL_REJECTED_TEXT
      : !res.ok
        ? `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（HTTP ${res.status}: ${res.error.message}）`
        : `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（服务端返回非权威状态码 HTTP ${res.status}）`;

    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: res.status,
      message,
      operationId: opId,
      receiptId: null,
      routePath: route.path,
      items: params.items,
      nextGuardState,
      revoked: isRevoked,
    };
  }

  pendingMobileActionKeys.delete(actionRetryKey);

  // R0-02 Hard Receipt Gate: reject ANY response with approvalSigned !== true or missing persisted receipt!
  const receiptCheck = validateServerApprovalReceipt({
    actionKind: effectiveAction,
    routePath: route.path,
    payload: res.data,
    expectedProjectId: target.projectId,
    expectedOpportunityId: target.opportunityId,
    expectedDraftId: target.targetDraftId,
    expectedVersion: targetVersion,
    expectedRenderedSha256: target.expectedRenderedSha256,
  });

  if (!receiptCheck.valid || !receiptCheck.receiptId) {
    return {
      ok: false,
      approved: false,
      readMarked: false,
      status: res.status,
      message: receiptCheck.reason,
      operationId: opId,
      receiptId: null,
      routePath: route.path,
      items: params.items, // Strictly unchanged!
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  const nextItems = params.items.map((item) =>
    item.id === params.itemId
      ? {
          ...item,
          status: 'approved' as const,
          approvalReceiptId: receiptCheck.receiptId,
        }
      : item,
  );

  return {
    ok: true,
    approved: true,
    readMarked: false,
    status: res.status,
    operationId: opId,
    receiptId: receiptCheck.receiptId,
    decisionId: receiptCheck.decisionId ?? null,
    resourceId: receiptCheck.resourceId ?? null,
    routePath: route.path,
    items: nextItems,
    nextGuardState: params.guardState,
    revoked: false,
    message: `服务端 HTTP ${res.status} 权威签认已批准（approvalSigned=true · 回执 ${receiptCheck.receiptId} · If-Match="v${targetVersion}"）。`,
  };
}
