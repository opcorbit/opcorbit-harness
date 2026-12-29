/**
 * R2-04 Mandatory Accessibility & 30-Second Commute Constants
 */
export const MIN_TOUCH_TARGET_PT = 44 as const;
export const MIN_BODY_FONT_PT = 16 as const;

export type CommuteTabId = 'needs_you' | 'chat' | 'runs';

export interface CommuteTabDescriptor {
  readonly id: CommuteTabId;
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly minTouchTargetPt: typeof MIN_TOUCH_TARGET_PT;
  readonly minBodyFontPt: typeof MIN_BODY_FONT_PT;
}

/**
 * Strictly 3 solid bottom tabs for the 30-second one-handed commute remote:
 * 1. needs_you (待拍板)
 * 2. chat (主力对话)
 * 3. runs (跑着的任务)
 */
export const COMMUTE_TABS: readonly [
  CommuteTabDescriptor,
  CommuteTabDescriptor,
  CommuteTabDescriptor,
] = [
  {
    id: 'needs_you',
    label: '待拍板',
    accessibilityLabel: '待拍板审批列表',
    minTouchTargetPt: MIN_TOUCH_TARGET_PT,
    minBodyFontPt: MIN_BODY_FONT_PT,
  },
  {
    id: 'chat',
    label: '主力对话',
    accessibilityLabel: '主力对话与快速指令',
    minTouchTargetPt: MIN_TOUCH_TARGET_PT,
    minBodyFontPt: MIN_BODY_FONT_PT,
  },
  {
    id: 'runs',
    label: '跑着的任务',
    accessibilityLabel: '运行中后台任务状态',
    minTouchTargetPt: MIN_TOUCH_TARGET_PT,
    minBodyFontPt: MIN_BODY_FONT_PT,
  },
] as const;

export interface AccessibilityValidationResult {
  valid: boolean;
  violations: string[];
}

export function validateCommuteAccessibilityMetrics(metrics: {
  touchTargetPt: number;
  bodyFontPt: number;
}): AccessibilityValidationResult {
  const violations: string[] = [];
  if (
    !Number.isFinite(metrics.touchTargetPt) ||
    metrics.touchTargetPt < MIN_TOUCH_TARGET_PT
  ) {
    violations.push(
      `Touch target ${metrics.touchTargetPt}pt is smaller than MIN_TOUCH_TARGET_PT (${MIN_TOUCH_TARGET_PT}pt).`,
    );
  }
  if (
    !Number.isFinite(metrics.bodyFontPt) ||
    metrics.bodyFontPt < MIN_BODY_FONT_PT
  ) {
    violations.push(
      `Body font size ${metrics.bodyFontPt}pt is smaller than MIN_BODY_FONT_PT (${MIN_BODY_FONT_PT}pt).`,
    );
  }
  return {
    valid: violations.length === 0,
    violations,
  };
}

export const ERR_PUSH_TOKEN_INVALID = 'ERR_PUSH_TOKEN_INVALID' as const;
export const ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH =
  'ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH' as const;
export const ERR_PUSH_TRANSPORT_UNAVAILABLE =
  'ERR_PUSH_TRANSPORT_UNAVAILABLE' as const;
export const ERR_DEEP_LINK_INVALID = 'ERR_DEEP_LINK_INVALID' as const;
export const ERR_DEEP_LINK_REVOKED = 'ERR_DEEP_LINK_REVOKED' as const;

export type PushProviderKind = 'expo' | 'apns';
export type PushEventType =
  | 'worker_done'
  | 'worker_failed'
  | 'needs_you_created';

export type LockScreenPrivacyMode = 'redacted' | 'generic_with_category';

export interface DevicePushTokenRegistration {
  deviceId: string;
  actorId: string;
  tenantId: string;
  provider: PushProviderKind;
  deviceToken: string;
  controlEpoch: number;
  privacyMode?: LockScreenPrivacyMode;
  appBundleId?: string;
}

export interface RegisteredDeviceToken extends DevicePushTokenRegistration {
  tokenId: string;
  privacyMode: LockScreenPrivacyMode;
  registeredAt: string;
}

export interface PushEventBase {
  eventId: string;
  tenantId: string;
  actorId: string;
  controlEpoch: number;
  idempotencyKey?: string;
  badgeCount?: number;
  /**
   * Sensitive business/task text that MUST NEVER be leaked onto the lock screen
   * under default privacy redaction.
   */
  sensitiveSummary?: string;
  occurredAt?: string;
}

export interface WorkerDonePushEvent extends PushEventBase {
  type: 'worker_done';
  dispatchId: string;
  sessionId?: string;
  routeTarget?: 'run' | 'session';
}

export interface WorkerFailedPushEvent extends PushEventBase {
  type: 'worker_failed';
  dispatchId: string;
  sessionId?: string;
  errorDetail?: string;
}

export interface NeedsYouCreatedPushEvent extends PushEventBase {
  type: 'needs_you_created';
  cardId: string;
  sessionId?: string;
  sensitivePrompt?: string;
}

export type PushTriggerEvent =
  | WorkerDonePushEvent
  | WorkerFailedPushEvent
  | NeedsYouCreatedPushEvent;

export interface PushDeliveryPayload {
  tokenId: string;
  deviceId: string;
  deviceToken: string;
  provider: PushProviderKind;
  title: string;
  body: string;
  deepLink: string;
  badge?: number;
  category: PushEventType;
  collapseId: string;
  eventId: string;
  idempotencyKey: string;
  privacyRedacted: true;
  data: {
    eventType: PushEventType;
    deepLink: string;
    cardId?: string;
    sessionId?: string;
    dispatchId?: string;
    controlEpoch: number;
  };
}

export interface PushTransportReceipt {
  ok: boolean;
  provider: PushProviderKind;
  receiptId: string | null;
  statusCode?: number;
  errorMessage?: string;
  tokenInvalidated?: boolean;
}

export interface PushTransport {
  readonly provider: PushProviderKind;
  send(payload: PushDeliveryPayload): Promise<PushTransportReceipt>;
}

export interface PushDeliveryRecord {
  deviceId: string;
  tokenId: string;
  provider: PushProviderKind;
  deepLink: string;
  receipt: PushTransportReceipt;
}

export interface PushDispatchReport {
  eventId: string;
  eventType: PushEventType;
  deepLink: string;
  delivered: PushDeliveryRecord[];
  deduplicatedDeviceIds: string[];
  rateLimitedDeviceIds: string[];
  skippedRevokedCount: number;
  failed: PushDeliveryRecord[];
}

export interface PushTokenRevocationScope {
  tenantId?: string;
  actorId?: string;
  deviceId?: string;
  newControlEpoch: number;
  reason: string;
}

export interface PushTokenRevocationReceipt {
  revokedCount: number;
  revokedDeviceIds: string[];
  revokedTokenIds: string[];
  newControlEpoch: number;
  reason: string;
  revokedAt: string;
}

export type CommuteAuthStatus =
  | 'AUTHENTICATED'
  | 'UNAUTHENTICATED'
  | 'OFFLINE_UNAUTHENTICATED';

export type NeedsYouCardStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'invalidated';

export type NeedsYouActionKind = 'approve' | 'release' | 'submit';

export interface NeedsYouCard {
  cardId: string;
  title: string;
  summary: string;
  actionKind: NeedsYouActionKind;
  decisionState?: 'rejected' | 'recorded_execution_pending' | 'execution_revoked' | 'report_adopted' | 'report_review_authorized' | 'deferred';
  status: NeedsYouCardStatus;
  version: number;
  opportunityId?: string;
  sessionId?: string;
  requiresBuyerSignoff?: boolean;
  serverReceiptId?: string | null;
  updatedAt: string;
}

export interface CommuteChatMessage {
  messageId: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

export type CommuteRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'unverifiable'
  | 'lost';

export interface CommuteRunSummary {
  dispatchId: string;
  nodeId: string;
  title: string;
  status: CommuteRunStatus;
  controlEpoch: number;
  startedAt: string;
  updatedAt: string;
}

export interface PersistedDecisionReceipt {
  persisted: boolean;
  receiptId: string;
  cardId: string;
  operationId: string;
  decision: 'approve' | 'reject';
  serverVersion: number;
  controlEpoch: number;
  persistedAt: string;
}

export type BackendRehydrateResponse =
  | {
      ok: true;
      httpStatus: 200;
      serverVersion: number;
      controlEpoch: number;
      revoked?: false;
      syncedAt: string;
      cards: readonly NeedsYouCard[];
      runs?: readonly CommuteRunSummary[];
      messages?: readonly CommuteChatMessage[];
    }
  | {
      ok: false;
      httpStatus: number;
      revoked?: boolean;
      clearClientCache?: boolean;
      errorCode?: string;
      message: string;
    };

export type BackendSubmitDecisionResponse =
  | {
      ok: true;
      httpStatus: number;
      receipt?: Partial<PersistedDecisionReceipt> | null;
      message?: string;
    }
  | {
      ok: false;
      httpStatus: number;
      revoked?: boolean;
      clearClientCache?: boolean;
      errorCode?: string;
      message: string;
    };

export interface CommuteBackendAdapter {
  fetchAuthoritativeState(params: {
    sessionToken: string | null;
    deviceId: string | null;
    actorId: string | null;
    targetCardIds?: readonly string[];
  }): Promise<BackendRehydrateResponse>;

  submitNeedsYouDecision(params: {
    cardId: string;
    decision: 'approve' | 'reject';
    note?: string;
    ifMatchVersion: number;
    expectedPolicyEpoch?: number;
    displayedNotice?: string;
    controlEpoch: number;
    operationId: string;
    idempotencyKey: string;
    sessionToken: string;
    actorId: string;
    deviceId: string;
  }): Promise<BackendSubmitDecisionResponse>;
}
