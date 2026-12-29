import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  ERR_RUNNER_AUTH_INVALID_SIGNATURE,
  ERR_RUNNER_AUTH_MISSING_HEADERS,
  ERR_RUNNER_AUTH_NONCE_REPLAY,
  ERR_RUNNER_AUTH_TIMESTAMP_SKEW,
  type RunnerAuthErrorCode,
} from './types';

export const RUNNER_PROTOCOL_VERSION = 'v1' as const;
export const RUNNER_HEADER_TIMESTAMP = 'x-opcorbit-timestamp' as const;
export const RUNNER_HEADER_NONCE = 'x-opcorbit-nonce' as const;
export const RUNNER_HEADER_SIGNATURE = 'x-opcorbit-signature' as const;
export const RUNNER_HEADER_KEY_ID = 'x-opcorbit-key-id' as const;

export const DEFAULT_MAX_TIMESTAMP_SKEW_MS = 30_000;
export const DEFAULT_NONCE_TTL_MS = 120_000;
export const DEFAULT_NONCE_MAX_ENTRIES = 50_000;

const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/i;

export function computeBodySha256Hex(rawBody: Buffer | Uint8Array | string = ''): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

export function buildRunnerCanonicalPayload(params: {
  method: string;
  pathWithQuery: string;
  timestamp: string;
  nonce: string;
  bodySha256: string;
}): string {
  return [
    RUNNER_PROTOCOL_VERSION,
    params.method.toUpperCase(),
    params.pathWithQuery,
    params.timestamp,
    params.nonce,
    params.bodySha256,
  ].join('\n');
}

export function computeRunnerHmacSignature(params: {
  secret: string;
  method: string;
  pathWithQuery: string;
  timestamp: string;
  nonce: string;
  rawBody?: Buffer | Uint8Array | string;
}): string {
  if (!params.secret || params.secret.length < 16) {
    throw new Error('Runner HMAC shared secret must be at least 16 characters');
  }
  const bodySha256 = computeBodySha256Hex(params.rawBody ?? '');
  const canonical = buildRunnerCanonicalPayload({
    method: params.method,
    pathWithQuery: params.pathWithQuery,
    timestamp: params.timestamp,
    nonce: params.nonce,
    bodySha256,
  });
  return createHmac('sha256', params.secret).update(canonical).digest('hex');
}

export function generateRunnerNonce(): string {
  return randomBytes(16).toString('hex');
}

export function signRunnerRequest(params: {
  secret: string;
  method: string;
  pathWithQuery: string;
  rawBody?: Buffer | Uint8Array | string;
  timestampMs?: number;
  nonce?: string;
  keyId?: string;
}): Record<string, string> {
  const timestamp = String(params.timestampMs ?? Date.now());
  const nonce = params.nonce ?? generateRunnerNonce();
  const signature = computeRunnerHmacSignature({
    secret: params.secret,
    method: params.method,
    pathWithQuery: params.pathWithQuery,
    timestamp,
    nonce,
    rawBody: params.rawBody,
  });

  return {
    [RUNNER_HEADER_TIMESTAMP]: timestamp,
    [RUNNER_HEADER_NONCE]: nonce,
    [RUNNER_HEADER_SIGNATURE]: signature,
    [RUNNER_HEADER_KEY_ID]: params.keyId ?? 'default',
  };
}

export class NonceReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options?: { ttlMs?: number; maxEntries?: number }) {
    this.ttlMs = Math.max(options?.ttlMs ?? DEFAULT_NONCE_TTL_MS, 1_000);
    this.maxEntries = Math.max(
      options?.maxEntries ?? DEFAULT_NONCE_MAX_ENTRIES,
      100,
    );
  }

  prune(nowMs: number): void {
    for (const [nonce, expiresAt] of this.seen) {
      if (expiresAt <= nowMs) {
        this.seen.delete(nonce);
      }
    }
    if (this.seen.size > this.maxEntries) {
      const overflow = this.seen.size - this.maxEntries;
      let removed = 0;
      for (const nonce of this.seen.keys()) {
        this.seen.delete(nonce);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  /**
   * Returns true if the nonce has not been seen before (and records it atomically);
   * returns false if it is a replay within the TTL window.
   */
  consume(nonce: string, nowMs = Date.now()): boolean {
    this.prune(nowMs);
    const existingExpiry = this.seen.get(nonce);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      return false;
    }
    this.seen.set(nonce, nowMs + this.ttlMs);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }

  clear(): void {
    this.seen.clear();
  }
}

export type RunnerAuthVerificationResult =
  | {
      ok: true;
      timestampMs: number;
      nonce: string;
      keyId: string;
    }
  | {
      ok: false;
      code: RunnerAuthErrorCode;
      message: string;
    };

function readSingleHeader(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
  name: string,
): string | null {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string') {
    const trimmed = raw[0].trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

export function verifyRunnerRequest(params: {
  secret: string;
  method: string;
  pathWithQuery: string;
  rawBody: Buffer | Uint8Array | string;
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>;
  replayGuard: NonceReplayGuard;
  nowMs?: number;
  maxSkewMs?: number;
}): RunnerAuthVerificationResult {
  const timestampRaw = readSingleHeader(params.headers, RUNNER_HEADER_TIMESTAMP);
  const nonce = readSingleHeader(params.headers, RUNNER_HEADER_NONCE);
  const signature = readSingleHeader(params.headers, RUNNER_HEADER_SIGNATURE);
  const keyId = readSingleHeader(params.headers, RUNNER_HEADER_KEY_ID) ?? 'default';

  if (!timestampRaw || !nonce || !signature) {
    return {
      ok: false,
      code: ERR_RUNNER_AUTH_MISSING_HEADERS,
      message: 'Missing required HMAC authentication headers (timestamp, nonce, signature).',
    };
  }

  if (!/^\d{10,16}$/.test(timestampRaw)) {
    return {
      ok: false,
      code: ERR_RUNNER_AUTH_TIMESTAMP_SKEW,
      message: 'Malformed runner authentication timestamp.',
    };
  }

  const timestampMs = Number(timestampRaw);
  const nowMs = params.nowMs ?? Date.now();
  const maxSkewMs = params.maxSkewMs ?? DEFAULT_MAX_TIMESTAMP_SKEW_MS;
  if (!Number.isFinite(timestampMs) || Math.abs(nowMs - timestampMs) > maxSkewMs) {
    return {
      ok: false,
      code: ERR_RUNNER_AUTH_TIMESTAMP_SKEW,
      message: `Runner authentication timestamp outside allowed skew window (${maxSkewMs}ms).`,
    };
  }

  if (!NONCE_PATTERN.test(nonce)) {
    return {
      ok: false,
      code: ERR_RUNNER_AUTH_INVALID_SIGNATURE,
      message: 'Malformed runner authentication nonce.',
    };
  }

  if (!HEX_SHA256_PATTERN.test(signature)) {
    return {
      ok: false,
      code: ERR_RUNNER_AUTH_INVALID_SIGNATURE,
      message: 'Malformed runner HMAC signature format.',
    };
  }

  const expectedHex = computeRunnerHmacSignature({
    secret: params.secret,
    method: params.method,
    pathWithQuery: params.pathWithQuery,
    timestamp: timestampRaw,
    nonce,
    rawBody: params.rawBody,
  });

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(signature.toLowerCase(), 'hex');

  if (
    expectedBuf.length !== providedBuf.length ||
    !timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return {
      ok: false,
      code: ERR_RUNNER_AUTH_INVALID_SIGNATURE,
      message: 'Invalid runner HMAC-SHA256 signature.',
    };
  }

  // Only consume nonce after signature validation succeeds so forged requests cannot pollute replay state,
  // while any replay of a valid signed request is deterministically rejected with 401.
  if (!params.replayGuard.consume(nonce, nowMs)) {
    return {
      ok: false,
      code: ERR_RUNNER_AUTH_NONCE_REPLAY,
      message: 'Replayed runner authentication nonce rejected.',
    };
  }

  return {
    ok: true,
    timestampMs,
    nonce,
    keyId,
  };
}
