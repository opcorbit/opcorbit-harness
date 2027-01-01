import { createHash } from 'node:crypto';
import type {
  PushDeliveryPayload,
  PushProviderKind,
  PushTransport,
  PushTransportReceipt,
} from './types';

export interface ExpoPushTransportOptions {
  endpointUrl?: string;
  accessToken?: string;
  fetchImpl?: typeof fetch;
}

export interface ExpoPushWireMessage {
  to: string;
  title: string;
  body: string;
  sound: 'default';
  priority: 'high';
  mutableContent: true;
  categoryId: string;
  badge?: number;
  data: PushDeliveryPayload['data'];
}

function pushWireData(data: PushDeliveryPayload['data']): PushDeliveryPayload['data'] {
  const { eventType, deepLink, controlEpoch, cardId, sessionId, dispatchId } = data;
  return {
    eventType, deepLink, controlEpoch,
    ...(cardId !== undefined ? { cardId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(dispatchId !== undefined ? { dispatchId } : {}),
  };
}

export function buildExpoPushWireMessage(
  payload: PushDeliveryPayload,
): ExpoPushWireMessage {
  return {
    to: payload.deviceToken,
    title: payload.title,
    body: payload.body,
    sound: 'default',
    priority: 'high',
    mutableContent: true,
    categoryId: payload.category,
    ...(typeof payload.badge === 'number' ? { badge: payload.badge } : {}),
    data: pushWireData(payload.data),
  };
}

/**
 * Pluggable Expo Push API transport (injectable `fetchImpl` so tests never hit live networks).
 */
export class ExpoPushTransport implements PushTransport {
  readonly provider = 'expo' as const;
  private readonly endpointUrl: string;
  private readonly accessToken?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options?: ExpoPushTransportOptions) {
    this.endpointUrl =
      options?.endpointUrl ?? 'https://exp.host/--/api/v2/push/send';
    this.accessToken = options?.accessToken;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  }

  async send(payload: PushDeliveryPayload): Promise<PushTransportReceipt> {
    const wire = buildExpoPushWireMessage(payload);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }

    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(wire),
      });

      let parsed: Record<string, unknown> | null = null;
      try {
        const raw = (await response.json()) as unknown;
        if (typeof raw === 'object' && raw !== null) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }

      const ticket =
        parsed && typeof parsed.data === 'object' && parsed.data !== null
          ? (parsed.data as Record<string, unknown>)
          : null;

      if (!response.ok || ticket?.status === 'error') {
        const details =
          ticket && typeof ticket.details === 'object' && ticket.details !== null
            ? (ticket.details as Record<string, unknown>)
            : null;
        const tokenInvalidated = details?.error === 'DeviceNotRegistered';
        return {
          ok: false,
          provider: 'expo',
          receiptId: null,
          statusCode: response.status,
          errorMessage: `Expo push rejected (HTTP ${response.status})`,
          tokenInvalidated,
        };
      }

      const receiptId =
        typeof ticket?.id === 'string' && ticket.id.length > 0
          ? ticket.id
          : `expo_${payload.eventId}`;
      return {
        ok: true,
        provider: 'expo',
        receiptId,
        statusCode: response.status,
      };
    } catch {
      return {
        ok: false,
        provider: 'expo',
        receiptId: null,
        errorMessage: 'Expo push network error',
      };
    }
  }
}

export interface ApnsWireRequest {
  deviceToken: string;
  headers: {
    'apns-topic': string;
    'apns-push-type': 'alert';
    'apns-priority': '10';
    'apns-collapse-id': string;
    'apns-id': string;
  };
  body: {
    aps: {
      alert: {
        title: string;
        body: string;
      };
      sound: 'default';
      badge?: number;
      'mutable-content': 1;
      category: string;
      'thread-id': string;
    };
    opcorbit: PushDeliveryPayload['data'];
  };
}

export type ApnsRequestSender = (request: ApnsWireRequest) => Promise<{
  statusCode: number;
  apnsId?: string;
  reason?: string;
}>;

export interface ApnsPushTransportOptions {
  topic: string;
  sender: ApnsRequestSender;
}

function opaqueApnsRequestId(id: string): string {
  const digest = createHash('sha256').update(id).digest();
  digest.writeUInt8((digest.readUInt8(6) & 0x0f) | 0x80, 6);
  digest.writeUInt8((digest.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = digest.toString('hex', 0, 16);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function buildApnsWireRequest(
  payload: PushDeliveryPayload,
  topic: string,
): ApnsWireRequest {
  return {
    deviceToken: payload.deviceToken,
    headers: {
      'apns-topic': topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-collapse-id': createHash('sha256').update(payload.collapseId).digest('hex'),
      'apns-id': opaqueApnsRequestId(payload.idempotencyKey),
    },
    body: {
      aps: {
        alert: {
          title: payload.title,
          body: payload.body,
        },
        sound: 'default',
        ...(typeof payload.badge === 'number' ? { badge: payload.badge } : {}),
        'mutable-content': 1,
        category: payload.category,
        'thread-id': `opcorbit.${payload.category}`,
      },
      opcorbit: pushWireData(payload.data),
    },
  };
}

/**
 * Pluggable APNs HTTP/2 transport adapter.
 */
export class ApnsPushTransport implements PushTransport {
  readonly provider = 'apns' as const;
  private readonly topic: string;
  private readonly sender: ApnsRequestSender;

  constructor(options: ApnsPushTransportOptions) {
    if (!options.topic.trim()) {
      throw new Error('ApnsPushTransport requires a non-empty apns-topic (bundle ID)');
    }
    this.topic = options.topic.trim();
    this.sender = options.sender;
  }

  async send(payload: PushDeliveryPayload): Promise<PushTransportReceipt> {
    const request = buildApnsWireRequest(payload, this.topic);
    try {
      const res = await this.sender(request);
      if (res.statusCode === 200) {
        return {
          ok: true,
          provider: 'apns',
          receiptId: res.apnsId ?? `apns_${payload.eventId}`,
          statusCode: 200,
        };
      }
      const tokenInvalidated =
        res.statusCode === 410 ||
        res.reason === 'Unregistered' ||
        res.reason === 'BadDeviceToken';
      return {
        ok: false,
        provider: 'apns',
        receiptId: null,
        statusCode: res.statusCode,
        errorMessage: `APNs rejected push (HTTP ${res.statusCode})`,
        tokenInvalidated,
      };
    } catch {
      return {
        ok: false,
        provider: 'apns',
        receiptId: null,
        errorMessage: 'APNs transport error',
      };
    }
  }
}

/**
 * Deterministic in-memory transport for offline verification & tests (zero external network).
 */
export class InMemoryPushTransport implements PushTransport {
  readonly provider: PushProviderKind;
  readonly deliveries: PushDeliveryPayload[] = [];
  private failureReason: string | null = null;
  private invalidateOnFailure = false;

  constructor(provider: PushProviderKind) {
    this.provider = provider;
  }

  setSimulatedFailure(
    reason: string | null,
    options?: { invalidateToken?: boolean },
  ): void {
    this.failureReason = reason;
    this.invalidateOnFailure = options?.invalidateToken ?? false;
  }

  async send(payload: PushDeliveryPayload): Promise<PushTransportReceipt> {
    if (this.failureReason) {
      return {
        ok: false,
        provider: this.provider,
        receiptId: null,
        statusCode: this.invalidateOnFailure ? 410 : 503,
        errorMessage: this.failureReason,
        tokenInvalidated: this.invalidateOnFailure,
      };
    }
    this.deliveries.push(payload);
    return {
      ok: true,
      provider: this.provider,
      receiptId: `mem_${this.provider}_${this.deliveries.length}`,
      statusCode: 200,
    };
  }
}
