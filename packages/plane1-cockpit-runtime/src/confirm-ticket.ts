/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Single-use, short-TTL (<=60s), action-bound HMAC-SHA256 human confirmation ticket
 * protocol (`p1tkt.v1`) shared out-of-band between native Tauri Rust backend and
 * `Plane1RuntimeServer`. The HMAC signing secret is strictly NEVER exposed to WebView JS.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const HUMAN_CONFIRM_TICKET_PREFIX = 'p1tkt.v1.' as const;
export const MAX_HUMAN_CONFIRM_TICKET_TTL_MS = 60_000 as const;
const MAX_CLOCK_SKEW_MS = 5_000 as const;

export type HumanConfirmActionKind = 'browser_irreversible' | 'pr_merge';

export interface HumanConfirmTicketPayload {
  readonly v: 1;
  readonly action: HumanConfirmActionKind;
  readonly actionId: string;
  readonly target: string;
  readonly nonce: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export type VerifyConfirmTicketResult =
  | {
      readonly ok: true;
      readonly payload: HumanConfirmTicketPayload;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'ERR_HUMAN_CONFIRM_TICKET_FORMAT'
        | 'ERR_HUMAN_CONFIRM_TICKET_SIGNATURE'
        | 'ERR_HUMAN_CONFIRM_TICKET_EXPIRED'
        | 'ERR_HUMAN_CONFIRM_TICKET_TTL_EXCEEDED'
        | 'ERR_HUMAN_CONFIRM_TICKET_ACTION_MISMATCH'
        | 'ERR_HUMAN_CONFIRM_TICKET_ACTION_ID_MISMATCH'
        | 'ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH'
        | 'ERR_HUMAN_CONFIRM_TICKET_REPLAYED';
      readonly message: string;
    };

function toBase64Url(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(input: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
  const std = padded.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return Buffer.from(std, 'base64');
  } catch {
    return null;
  }
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeHumanConfirmTicketHmacHex(
  secret: string,
  signingInput: string,
): string {
  return crypto
    .createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(Buffer.from(signingInput, 'utf8'))
    .digest('hex');
}

export function signHumanConfirmTicket(
  secret: string,
  input: {
    readonly action: HumanConfirmActionKind;
    readonly actionId: string;
    readonly target: string;
    readonly ttlMs?: number;
    readonly nowMs?: number;
    readonly nonce?: string;
  },
): string {
  const issuedAtMs = input.nowMs ?? Date.now();
  const ttlMs = Math.min(
    MAX_HUMAN_CONFIRM_TICKET_TTL_MS,
    Math.max(1_000, Math.floor(input.ttlMs ?? MAX_HUMAN_CONFIRM_TICKET_TTL_MS)),
  );
  const payload: HumanConfirmTicketPayload = {
    v: 1,
    action: input.action,
    actionId: input.actionId,
    target: input.target,
    nonce: input.nonce ?? crypto.randomBytes(16).toString('hex'),
    issuedAtMs,
    expiresAtMs: issuedAtMs + ttlMs,
  };
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signingInput = `${HUMAN_CONFIRM_TICKET_PREFIX}${payloadB64}`;
  const sigHex = computeHumanConfirmTicketHmacHex(secret, signingInput);
  return `${signingInput}.${sigHex}`;
}

interface ConsumedTicketsDiskSchema {
  readonly schemaVersion: 1;
  readonly entries: Record<string, number>;
}

/**
 * Atomic file-backed consumed-ticket nonce store (survives server restarts,
 * writes via `tmp` + `fsync` + `rename` + parent dir `fsync`).
 */
export class FileBackedConsumedTicketStore {
  readonly filePath: string;
  private readonly consumed = new Map<string, number>();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8').trim();
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<ConsumedTicketsDiskSchema>;
      if (
        parsed.schemaVersion === 1 &&
        parsed.entries &&
        typeof parsed.entries === 'object'
      ) {
        for (const [nonce, exp] of Object.entries(parsed.entries)) {
          if (typeof exp === 'number' && Number.isFinite(exp)) {
            this.consumed.set(nonce, exp);
          }
        }
      }
    } catch {
      // Fail-safe: keep existing map if file unreadable
    }
  }

  private pruneExpired(nowMs: number): void {
    // Retain consumed nonces for 5 minutes beyond expiration to prevent clock-skew replay
    const cutoff = nowMs - 5 * 60_000;
    for (const [nonce, exp] of this.consumed.entries()) {
      if (exp < cutoff) {
        this.consumed.delete(nonce);
      }
    }
  }

  private flushToDisk(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const entries: Record<string, number> = {};
    for (const [nonce, exp] of this.consumed.entries()) {
      entries[nonce] = exp;
    }
    const serialized =
      JSON.stringify(
        { schemaVersion: 1, entries } satisfies ConsumedTicketsDiskSchema,
        null,
        2,
      ) + '\n';
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
    fs.closeSync(fd);
    fs.renameSync(tmpPath, this.filePath);
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  }

  has(nonce: string): boolean {
    return this.consumed.has(nonce);
  }

  consume(nonce: string, expiresAtMs: number, nowMs = Date.now()): boolean {
    this.pruneExpired(nowMs);
    if (this.consumed.has(nonce)) {
      return false;
    }
    this.consumed.set(nonce, expiresAtMs);
    this.flushToDisk();
    return true;
  }
}

export function verifyAndConsumeHumanConfirmTicket(params: {
  readonly ticket: string;
  readonly secret: string;
  readonly expectedAction: HumanConfirmActionKind;
  readonly expectedActionId: string;
  readonly expectedTarget: string;
  readonly expectedTargetAliases?: readonly string[];
  readonly consumedStore: FileBackedConsumedTicketStore;
  readonly nowMs?: number;
}): VerifyConfirmTicketResult {
  const nowMs = params.nowMs ?? Date.now();
  const trimmed = params.ticket.trim();
  if (!trimmed.startsWith(HUMAN_CONFIRM_TICKET_PREFIX)) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_FORMAT',
      message: 'Human confirmation ticket must use p1tkt.v1.<payload>.<sig> format.',
    };
  }

  const rest = trimmed.slice(HUMAN_CONFIRM_TICKET_PREFIX.length);
  const dotIdx = rest.indexOf('.');
  if (dotIdx <= 0 || rest.indexOf('.', dotIdx + 1) !== -1) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_FORMAT',
      message: 'Malformed p1tkt.v1 ticket structure.',
    };
  }

  const payloadB64 = rest.slice(0, dotIdx);
  const presentedSig = rest.slice(dotIdx + 1).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(presentedSig)) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_SIGNATURE',
      message: 'Invalid HMAC-SHA256 signature encoding on human confirmation ticket.',
    };
  }

  const signingInput = `${HUMAN_CONFIRM_TICKET_PREFIX}${payloadB64}`;
  const expectedSig = computeHumanConfirmTicketHmacHex(
    params.secret,
    signingInput,
  );
  if (!constantTimeHexEqual(presentedSig, expectedSig)) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_SIGNATURE',
      message: 'Human confirmation ticket HMAC-SHA256 signature mismatch.',
    };
  }

  const rawBuf = fromBase64Url(payloadB64);
  if (!rawBuf) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_FORMAT',
      message: 'Invalid base64url payload on human confirmation ticket.',
    };
  }

  let parsed: Partial<HumanConfirmTicketPayload>;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8')) as Partial<HumanConfirmTicketPayload>;
  } catch {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_FORMAT',
      message: 'Human confirmation ticket payload is not valid JSON.',
    };
  }

  if (
    parsed.v !== 1 ||
    (parsed.action !== 'browser_irreversible' && parsed.action !== 'pr_merge') ||
    typeof parsed.actionId !== 'string' ||
    parsed.actionId.trim().length === 0 ||
    typeof parsed.target !== 'string' ||
    typeof parsed.nonce !== 'string' ||
    parsed.nonce.trim().length < 16 ||
    typeof parsed.issuedAtMs !== 'number' ||
    typeof parsed.expiresAtMs !== 'number' ||
    !Number.isFinite(parsed.issuedAtMs) ||
    !Number.isFinite(parsed.expiresAtMs)
  ) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_FORMAT',
      message: 'Human confirmation ticket payload missing required fields.',
    };
  }

  if (
    parsed.expiresAtMs <= parsed.issuedAtMs ||
    parsed.expiresAtMs - parsed.issuedAtMs > MAX_HUMAN_CONFIRM_TICKET_TTL_MS
  ) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_TTL_EXCEEDED',
      message: `Human confirmation ticket TTL must be within 1..${MAX_HUMAN_CONFIRM_TICKET_TTL_MS}ms.`,
    };
  }

  if (nowMs > parsed.expiresAtMs || parsed.issuedAtMs > nowMs + MAX_CLOCK_SKEW_MS) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_EXPIRED',
      message: 'Human confirmation ticket has expired or is not yet valid.',
    };
  }

  if (parsed.action !== params.expectedAction) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_ACTION_MISMATCH',
      message: `Human confirmation ticket action "${parsed.action}" does not match expected "${params.expectedAction}".`,
    };
  }

  const normalizedExpectedId = params.expectedActionId.trim();
  if (
    normalizedExpectedId.length === 0 ||
    parsed.actionId.trim() !== normalizedExpectedId
  ) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_ACTION_ID_MISMATCH',
      message: `Human confirmation ticket actionId "${parsed.actionId}" does not match expected "${normalizedExpectedId}".`,
    };
  }

  const normalizedExpectedTarget = params.expectedTarget.trim();
  const allowedTargets = [
    normalizedExpectedTarget,
    ...(params.expectedTargetAliases ?? []).map((t) => t.trim()),
  ].filter((t) => t.length > 0);
  if (
    normalizedExpectedTarget.length === 0 ||
    !allowedTargets.includes(parsed.target.trim())
  ) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH',
      message: `Human confirmation ticket target "${parsed.target}" does not match expected "${normalizedExpectedTarget}".`,
    };
  }

  if (!params.consumedStore.consume(parsed.nonce, parsed.expiresAtMs, nowMs)) {
    return {
      ok: false,
      code: 'ERR_HUMAN_CONFIRM_TICKET_REPLAYED',
      message: 'Human confirmation ticket has already been consumed (single-use replay blocked).',
    };
  }

  return {
    ok: true,
    payload: parsed as HumanConfirmTicketPayload,
  };
}
