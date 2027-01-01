import { createHash } from 'node:crypto';
import {
  assertValidEntityId,
  buildNeedsYouDeepLink,
  buildRunDeepLink,
  buildSessionDeepLink,
} from './deep-link';
import {
  ERR_PUSH_TOKEN_INVALID,
  ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH,
  ERR_PUSH_TRANSPORT_UNAVAILABLE,
  type DevicePushTokenRegistration,
  type PushDeliveryPayload,
  type PushDeliveryRecord,
  type PushDispatchReport,
  type PushEventType,
  type PushProviderKind,
  type PushTokenRevocationReceipt,
  type PushTokenRevocationScope,
  type PushTransport,
  type PushTriggerEvent,
  type RegisteredDeviceToken,
} from './types';

export const DEFAULT_PUSH_DEDUPE_WINDOW_MS = 5 * 60_000;

/**
 * Default lock-screen privacy-redacted templates.
 * Strictly zero business content, customer names, prompt excerpts, or error details on lock screen.
 */
const LOCK_SCREEN_REDACTED_COPY: Record<
  PushEventType,
  { title: string; body: string }
> = {
  needs_you_created: {
    title: 'OpcOrbit · 待拍板',
    body: '有 1 项待确认决策，解锁后查看详情',
  },
  worker_done: {
    title: 'OpcOrbit · 任务已完成',
    body: '后台 Worker 已执行完毕，解锁后查看结果',
  },
  worker_failed: {
    title: 'OpcOrbit · 任务异常中断',
    body: '后台 Worker 运行异常，解锁后查看详情',
  },
};

/**
 * Utility sanitizer for stripping emails, tokens, secrets, phones, and long content
 * whenever a caller explicitly builds safe telemetry summaries.
 */
export function redactLockScreenText(input: string): string {
  return input
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\b(?:sk|pk|tok|Bearer)[-_A-Za-z0-9]{8,}\b/gi, '[redacted-token]')
    .replace(/\b1[3-9]\d{9}\b/g, '[redacted-phone]')
    .replace(/[¥$€£]\s?\d[\d,]*(?:\.\d+)?/g, '[redacted-amount]')
    .slice(0, 64);
}

export class PushDispatcherError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PushDispatcherError';
    this.code = code;
  }
}

export interface MobilePushDispatcherOptions {
  transports?: readonly PushTransport[];
  dedupeWindowMs?: number;
  /**
   * Optional anti-spam minimum interval between notifications of the same category
   * to the same device (defaults to 0 = disabled unless configured).
   */
  minIntervalPerCategoryMs?: number;
  now?: () => number;
  onTokenRevoked?: (receipt: PushTokenRevocationReceipt) => void;
}

/**
 * R2-04 Mobile Push Wake Gateway (`MobilePushDispatcher`):
 * - Listens to `worker_done`, `worker_failed`, `needs_you_created` events
 * - Builds deep links (`opcorbit://needs-you/:cardId`, `opcorbit://session/:sessionId`, `opcorbit://run/:dispatchId`)
 * - Pluggable Expo Push / APNs transports
 * - C01 revocation immediately purges push tokens and blocks stale-epoch re-registration
 * - Default lock-screen privacy redaction + idempotent deduplication + optional burst coalescing
 */
export class MobilePushDispatcher {
  private readonly transports = new Map<PushProviderKind, PushTransport>();
  private readonly tokensByDevice = new Map<string, RegisteredDeviceToken>();
  private readonly revokedEpochByDevice = new Map<string, number>();
  private readonly revokedEpochByActor = new Map<string, number>();
  private readonly revokedEpochByTenant = new Map<string, number>();
  private readonly dedupeCache = new Map<string, number>();
  private readonly inFlightDedupeKeys = new Set<string>();
  private readonly lastCategoryDeliveryAt = new Map<string, number>();

  private readonly dedupeWindowMs: number;
  private readonly minIntervalPerCategoryMs: number;
  private readonly now: () => number;
  private readonly onTokenRevoked?: (receipt: PushTokenRevocationReceipt) => void;

  constructor(options?: MobilePushDispatcherOptions) {
    this.dedupeWindowMs = Math.max(
      options?.dedupeWindowMs ?? DEFAULT_PUSH_DEDUPE_WINDOW_MS,
      1_000,
    );
    this.minIntervalPerCategoryMs = Math.max(
      options?.minIntervalPerCategoryMs ?? 0,
      0,
    );
    this.now = options?.now ?? (() => Date.now());
    this.onTokenRevoked = options?.onTokenRevoked;

    if (options?.transports) {
      for (const transport of options.transports) {
        this.registerTransport(transport);
      }
    }
  }

  registerTransport(transport: PushTransport): void {
    this.transports.set(transport.provider, transport);
  }

  private getEffectiveRevokedEpoch(scope: {
    tenantId: string;
    actorId: string;
    deviceId: string;
  }): number {
    return Math.max(
      this.revokedEpochByTenant.get(scope.tenantId) ?? 0,
      this.revokedEpochByActor.get(scope.actorId) ?? 0,
      this.revokedEpochByDevice.get(scope.deviceId) ?? 0,
    );
  }

  registerDeviceToken(
    registration: DevicePushTokenRegistration,
  ): RegisteredDeviceToken {
    const deviceId = registration.deviceId.trim();
    const actorId = registration.actorId.trim();
    const tenantId = registration.tenantId.trim();
    const deviceToken = registration.deviceToken.trim();

    if (!deviceId || !actorId || !tenantId || deviceToken.length < 8) {
      throw new PushDispatcherError(
        ERR_PUSH_TOKEN_INVALID,
        'Device push registration requires non-empty deviceId, actorId, tenantId, and valid deviceToken.',
      );
    }

    if (
      !Number.isInteger(registration.controlEpoch) ||
      registration.controlEpoch < 1
    ) {
      throw new PushDispatcherError(
        ERR_PUSH_TOKEN_INVALID,
        'Device push registration requires a positive integer controlEpoch.',
      );
    }

    const revokedFloor = this.getEffectiveRevokedEpoch({
      tenantId,
      actorId,
      deviceId,
    });
    if (registration.controlEpoch <= revokedFloor) {
      throw new PushDispatcherError(
        ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH,
        `Refused push token registration at controlEpoch ${registration.controlEpoch} with revocation through epoch ${revokedFloor}.`,
      );
    }

    const tokenId = `ptok_${createHash('sha256')
      .update(`${tenantId}:${actorId}:${deviceId}:${registration.provider}`)
      .digest('hex')
      .slice(0, 16)}`;

    const record: RegisteredDeviceToken = {
      ...registration,
      deviceId,
      actorId,
      tenantId,
      deviceToken,
      tokenId,
      privacyMode: registration.privacyMode ?? 'redacted',
      registeredAt: new Date(this.now()).toISOString(),
    };

    this.tokensByDevice.set(deviceId, record);
    return { ...record };
  }

  unregisterDeviceToken(deviceId: string, reason = 'manual_unregister'): boolean {
    const existing = this.tokensByDevice.get(deviceId);
    if (!existing) return false;
    this.tokensByDevice.delete(deviceId);
    this.onTokenRevoked?.({
      revokedCount: 1,
      revokedDeviceIds: [deviceId],
      revokedTokenIds: [existing.tokenId],
      newControlEpoch: existing.controlEpoch,
      reason,
      revokedAt: new Date(this.now()).toISOString(),
    });
    return true;
  }

  /**
   * C01 Revocation Push Token Purge:
   * Immediately deletes all matching active push tokens so zero further notifications
   * or lock-screen previews can ever be sent to revoked sessions/devices.
   */
  revokeDeviceTokensByControlEpoch(
    scope: PushTokenRevocationScope,
  ): PushTokenRevocationReceipt {
    const newEpoch = Math.max(1, Math.floor(scope.newControlEpoch));

    if (scope.deviceId) {
      const prev = this.revokedEpochByDevice.get(scope.deviceId) ?? 0;
      this.revokedEpochByDevice.set(scope.deviceId, Math.max(prev, newEpoch));
    } else if (scope.actorId) {
      const prev = this.revokedEpochByActor.get(scope.actorId) ?? 0;
      this.revokedEpochByActor.set(scope.actorId, Math.max(prev, newEpoch));
    } else if (scope.tenantId) {
      const prev = this.revokedEpochByTenant.get(scope.tenantId) ?? 0;
      this.revokedEpochByTenant.set(scope.tenantId, Math.max(prev, newEpoch));
    }

    const revokedDeviceIds: string[] = [];
    const revokedTokenIds: string[] = [];

    for (const [deviceId, token] of this.tokensByDevice) {
      const matchesTenant =
        !scope.tenantId || token.tenantId === scope.tenantId;
      const matchesActor = !scope.actorId || token.actorId === scope.actorId;
      const matchesDevice =
        !scope.deviceId || token.deviceId === scope.deviceId;
      const hasAnyFilter = Boolean(
        scope.tenantId || scope.actorId || scope.deviceId,
      );

      if (
        hasAnyFilter &&
        matchesTenant &&
        matchesActor &&
        matchesDevice &&
        token.controlEpoch <= newEpoch
      ) {
        this.tokensByDevice.delete(deviceId);
        revokedDeviceIds.push(deviceId);
        revokedTokenIds.push(token.tokenId);
      }
    }

    const receipt: PushTokenRevocationReceipt = {
      revokedCount: revokedDeviceIds.length,
      revokedDeviceIds,
      revokedTokenIds,
      newControlEpoch: newEpoch,
      reason: scope.reason,
      revokedAt: new Date(this.now()).toISOString(),
    };
    this.onTokenRevoked?.(receipt);
    return receipt;
  }

  listActiveTokens(filter?: {
    tenantId?: string;
    actorId?: string;
    deviceId?: string;
  }): RegisteredDeviceToken[] {
    const list: RegisteredDeviceToken[] = [];
    for (const token of this.tokensByDevice.values()) {
      if (filter?.tenantId && token.tenantId !== filter.tenantId) continue;
      if (filter?.actorId && token.actorId !== filter.actorId) continue;
      if (filter?.deviceId && token.deviceId !== filter.deviceId) continue;
      list.push({ ...token });
    }
    return list;
  }

  private resolveDeepLink(event: PushTriggerEvent): {
    deepLink: string;
    entityId: string;
    cardId?: string;
    sessionId?: string;
    dispatchId?: string;
  } {
    const optionalEntityId = (
      value: string | undefined,
      label: string,
    ): string | undefined =>
      value === undefined ? undefined : assertValidEntityId(value, label);

    switch (event.type) {
      case 'needs_you_created': {
        const cardId = assertValidEntityId(event.cardId, 'cardId');
        const sessionId = optionalEntityId(event.sessionId, 'sessionId');
        return {
          deepLink: buildNeedsYouDeepLink(cardId),
          entityId: cardId,
          cardId,
          ...(sessionId !== undefined ? { sessionId } : {}),
        };
      }
      case 'worker_done': {
        const dispatchId = assertValidEntityId(event.dispatchId, 'dispatchId');
        const sessionId = optionalEntityId(event.sessionId, 'sessionId');
        if (event.routeTarget === 'session' && sessionId !== undefined) {
          return {
            deepLink: buildSessionDeepLink(sessionId),
            entityId: sessionId,
            sessionId,
            dispatchId,
          };
        }
        return {
          deepLink: buildRunDeepLink(dispatchId),
          entityId: dispatchId,
          dispatchId,
          ...(sessionId !== undefined ? { sessionId } : {}),
        };
      }
      case 'worker_failed': {
        const dispatchId = assertValidEntityId(event.dispatchId, 'dispatchId');
        const sessionId = optionalEntityId(event.sessionId, 'sessionId');
        return {
          deepLink: buildRunDeepLink(dispatchId),
          entityId: dispatchId,
          dispatchId,
          ...(sessionId !== undefined ? { sessionId } : {}),
        };
      }
      default:
        throw new PushDispatcherError(
          ERR_PUSH_TOKEN_INVALID,
          'Invalid push event type.',
        );
    }
  }

  private pruneDedupeCache(nowMs: number): void {
    for (const [key, expiresAt] of this.dedupeCache) {
      if (expiresAt <= nowMs) {
        this.dedupeCache.delete(key);
      }
    }
  }

  async dispatchEvent(event: PushTriggerEvent): Promise<PushDispatchReport> {
    if (
      typeof event.controlEpoch !== 'number' ||
      !Number.isSafeInteger(event.controlEpoch) ||
      event.controlEpoch < 1
    ) {
      throw new PushDispatcherError(
        ERR_PUSH_TOKEN_INVALID,
        'Push event dispatch requires a positive safe integer controlEpoch.',
      );
    }

    const nowMs = this.now();
    this.pruneDedupeCache(nowMs);

    const route = this.resolveDeepLink(event);
    const baseIdempotencyKey =
      event.idempotencyKey?.trim() || `${event.type}:${route.entityId}`;

    const delivered: PushDeliveryRecord[] = [];
    const failed: PushDeliveryRecord[] = [];
    const deduplicatedDeviceIds: string[] = [];
    const rateLimitedDeviceIds: string[] = [];
    let skippedRevokedCount = 0;

    const candidateTokens = Array.from(this.tokensByDevice.values()).filter(
      (token) =>
        token.tenantId === event.tenantId && token.actorId === event.actorId,
    );

    const redactedCopy = LOCK_SCREEN_REDACTED_COPY[event.type];

    for (const token of candidateTokens) {
      const isCurrentRegistration = this.tokensByDevice.get(token.deviceId) === token;
      const revokedFloor = this.getEffectiveRevokedEpoch({
        tenantId: token.tenantId,
        actorId: token.actorId,
        deviceId: token.deviceId,
      });

      // Enforce C01 revocation & stale-epoch rejection before sending
      if (token.controlEpoch <= revokedFloor || token.controlEpoch < event.controlEpoch) {
        if (isCurrentRegistration) this.tokensByDevice.delete(token.deviceId);
        skippedRevokedCount += 1;
        continue;
      }
      // An earlier send in this fanout may have yielded during token replacement.
      if (!isCurrentRegistration) continue;

      const deviceScope = [token.tenantId, token.actorId, token.deviceId];
      const dedupeKey = JSON.stringify([...deviceScope, baseIdempotencyKey]);
      const existingExpiry = this.dedupeCache.get(dedupeKey);
      if (
        this.inFlightDedupeKeys.has(dedupeKey) ||
        (existingExpiry !== undefined && existingExpiry > nowMs)
      ) {
        deduplicatedDeviceIds.push(token.deviceId);
        continue;
      }

      // Optional anti-spam rate limiting per (deviceId, category)
      const rateKey = JSON.stringify([...deviceScope, event.type]);
      if (this.minIntervalPerCategoryMs > 0) {
        const lastSentAt = this.lastCategoryDeliveryAt.get(rateKey);
        if (
          lastSentAt !== undefined &&
          nowMs - lastSentAt < this.minIntervalPerCategoryMs
        ) {
          rateLimitedDeviceIds.push(token.deviceId);
          continue;
        }
      }

      const transport = this.transports.get(token.provider);
      if (!transport) {
        failed.push({
          deviceId: token.deviceId,
          tokenId: token.tokenId,
          provider: token.provider,
          deepLink: route.deepLink,
          receipt: {
            ok: false,
            provider: token.provider,
            receiptId: null,
            errorMessage: `${ERR_PUSH_TRANSPORT_UNAVAILABLE}: no transport registered for provider "${token.provider}"`,
          },
        });
        continue;
      }

      // Default lock-screen privacy redaction: NEVER embed sensitiveSummary, sensitivePrompt, or errorDetail!
      const payload: PushDeliveryPayload = {
        tokenId: token.tokenId,
        deviceId: token.deviceId,
        deviceToken: token.deviceToken,
        provider: token.provider,
        title: redactedCopy.title,
        body: redactedCopy.body,
        deepLink: route.deepLink,
        ...(typeof event.badgeCount === 'number'
          ? { badge: Math.max(0, Math.floor(event.badgeCount)) }
          : {}),
        category: event.type,
        collapseId: baseIdempotencyKey,
        eventId: event.eventId,
        idempotencyKey: baseIdempotencyKey,
        privacyRedacted: true,
        data: {
          eventType: event.type,
          deepLink: route.deepLink,
          ...(route.cardId ? { cardId: route.cardId } : {}),
          ...(route.sessionId ? { sessionId: route.sessionId } : {}),
          ...(route.dispatchId ? { dispatchId: route.dispatchId } : {}),
          controlEpoch: event.controlEpoch,
        },
      };

      this.inFlightDedupeKeys.add(dedupeKey);
      try {
        const receipt = await transport.send(payload);
        const record: PushDeliveryRecord = {
          deviceId: token.deviceId,
          tokenId: token.tokenId,
          provider: token.provider,
          deepLink: route.deepLink,
          receipt,
        };

        if (receipt.ok) {
          this.dedupeCache.set(dedupeKey, nowMs + this.dedupeWindowMs);
          this.lastCategoryDeliveryAt.set(rateKey, nowMs);
          delivered.push(record);
        } else {
          if (receipt.tokenInvalidated && this.tokensByDevice.get(token.deviceId) === token) {
            this.tokensByDevice.delete(token.deviceId);
          }
          failed.push(record);
        }
      } finally {
        this.inFlightDedupeKeys.delete(dedupeKey);
      }
    }

    return {
      eventId: event.eventId,
      eventType: event.type,
      deepLink: route.deepLink,
      delivered,
      deduplicatedDeviceIds,
      rateLimitedDeviceIds,
      skippedRevokedCount,
      failed,
    };
  }
}
