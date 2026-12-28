import { z } from 'zod';
import type { InboxApprovalItem } from '../data/synthetic-fixtures';
import {
  createOperationId,
  opcorbitMobileFetch,
  type MobileAuthStatus,
} from './api';
import {
  F07_OFFLINE_APPROVAL_REJECTED_TEXT,
  evaluateOfflineGuard,
  markVersionSyncStaleOffline,
  type OfflineGuardState,
} from './offline-guard';
import { defaultScopedCache, type ScopedCacheStore } from './scoped-cache';

const ServerActionReceiptSchema = z.unknown();

export interface GuardedInboxActionParams {
  itemId: string;
  items: InboxApprovalItem[];
  guardState: OfflineGuardState;
  authStatus: MobileAuthStatus;
  sessionToken: string | null;
  baseUrl: string;
  actorId: string;
  cacheStore?: ScopedCacheStore;
  fetchImpl?: typeof fetch;
}

export interface GuardedInboxActionOutcome {
  ok: boolean;
  approved: boolean;
  status: number;
  message: string;
  operationId: string | null;
  items: InboxApprovalItem[];
  nextGuardState: OfflineGuardState;
  revoked: boolean;
}

function resolveInboxActionPath(item: InboxApprovalItem): string {
  switch (item.actionKind) {
    case 'approve':
      return `/api/v1/deliverables/${encodeURIComponent(item.id)}/approve`;
    case 'release':
      return '/api/v1/releases';
    case 'submit':
      return `/api/v1/inbox/${encodeURIComponent(item.id)}/read`;
  }
}

/**
 * P1-4 Hard Fail-Closed Inbox Approval Executor:
 * - STRICTLY FORBIDS marking any inbox/approval item as `approved` without an
 *   actual HTTP 200 or 201 receipt from the authoritative backend!
 * - When offline, un-rehydrated (`stale_offline`), unauthenticated, or when the
 *   server returns non-200/201 / 503 / network error / timeout, the item MUST
 *   remain unapproved (`pending`, `approved === false`) and surface the exact
 *   error `F07 离线禁止审批（无服务端权威回执，拒绝本地假通过）`.
 */
export async function executeGuardedInboxAction(
  params: GuardedInboxActionParams,
): Promise<GuardedInboxActionOutcome> {
  const target = params.items.find((i) => i.id === params.itemId);
  if (!target) {
    return {
      ok: false,
      approved: false,
      status: 404,
      message: 'Resource not found (404)',
      operationId: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  if (target.status === 'invalidated') {
    return {
      ok: false,
      approved: false,
      status: 409,
      message: '该记录已因证据版本变更自动失效，禁止基于旧版本继续审批。',
      operationId: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  if (target.requiresBuyerSignoff) {
    return {
      ok: false,
      approved: false,
      status: 422,
      message:
        '阻断项未关闭（缺少实际买单人预算签字），服务端 422 禁止 03→04 放行。',
      operationId: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  // F07 pre-flight offline / stale_offline / un-rehydrated hard lock
  const gate = evaluateOfflineGuard(params.guardState, target.actionKind);
  if (!gate.allowed) {
    return {
      ok: false,
      approved: false,
      status: 503,
      message: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
      operationId: null,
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
      status: 401,
      message: `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（当前状态：${params.authStatus}，请先完成服务端登录）`,
      operationId: null,
      items: params.items,
      nextGuardState: params.guardState,
      revoked: false,
    };
  }

  const opId = createOperationId('op_appr');
  const idempotencyKey = `idem_${opId}`;
  const path = resolveInboxActionPath(target);

  const res = await opcorbitMobileFetch(path, ServerActionReceiptSchema, {
    baseUrl: params.baseUrl,
    method: 'POST',
    sessionToken: token,
    ifMatchVersion: target.version,
    idempotencyKey,
    operationId: opId,
    guardedAction: target.actionKind,
    offlineGuardState: params.guardState,
    cacheStore: params.cacheStore ?? defaultScopedCache,
    fetchImpl: params.fetchImpl,
    body: {
      operationId: opId,
      inboxItemId: target.id,
      opportunityId: target.opportunityId,
      actionKind: target.actionKind,
      ifMatchVersion: target.version,
      actorId: params.actorId,
    },
  });

  // Strict P1-4 receipt gate: ONLY HTTP 200 or 201 server receipt authorizes approved=true!
  if (!res.ok || (res.status !== 200 && res.status !== 201)) {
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
      status: res.status,
      message,
      operationId: opId,
      items: params.items, // Strictly unchanged (remains pending / unapproved!)
      nextGuardState,
      revoked: isRevoked,
    };
  }

  const nextItems = params.items.map((item) =>
    item.id === params.itemId ? { ...item, status: 'approved' as const } : item,
  );

  return {
    ok: true,
    approved: true,
    status: res.status,
    operationId: opId,
    items: nextItems,
    nextGuardState: params.guardState,
    revoked: false,
    message: `服务端 HTTP ${res.status} 权威确认已审批（If-Match="v${target.version}" · ${opId}）。`,
  };
}
