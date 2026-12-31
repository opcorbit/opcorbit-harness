import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { HumanApprovalReceipt } from './client-types';

export const MAX_APPROVAL_TTL_MS = 60_000;
const hexSha256 = /^[a-f0-9]{64}$/;
const actions = new Set(['triage_apply', 'plan_yellow_gate', 'merge_queue_execute']);
export type ApprovalExpectation = Pick<HumanApprovalReceipt, 'action' | 'targetId' | 'payloadSha256'>;
type Claims = Omit<HumanApprovalReceipt, 'signature'>;
export type ApprovalFailureCode = 'ERR_APPROVAL_REQUIRED' | 'ERR_APPROVAL_INVALID' |
  'ERR_APPROVAL_EXPIRED' | 'ERR_APPROVAL_MISMATCH' | 'ERR_APPROVAL_REPLAYED' | 'ERR_APPROVAL_STORE';
export type ApprovalResult = { ok: true } | { ok: false; code: ApprovalFailureCode; message: string };

export class ApprovalRequiredError extends Error {
  constructor(readonly code: ApprovalFailureCode, message: string) {
    super(message);
    this.name = 'ApprovalRequiredError';
  }
}

export interface ConsumedNonceStore {
  consume(nonce: string): Promise<boolean>;
}

export class FileBackedConsumedNonceStore implements ConsumedNonceStore {
  constructor(private readonly directory: string) {}

  async consume(nonce: string): Promise<boolean> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const key = createHash('sha256').update(nonce).digest('hex');
    const destination = join(this.directory, `${key}.used`);
    const lock = join(this.directory, `${key}.claim`);
    try {
      await mkdir(lock, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    const temporary = join(this.directory, `${key}.${randomUUID()}.tmp`);
    try {
      if (await stat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      })) return false;
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile('consumed\n');
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, destination);
      const directory = await open(this.directory, 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      return true;
    } finally {
      await rm(temporary, { force: true });
      await rm(lock, { recursive: true });
    }
  }
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalClaims(receipt: Claims): string {
  const { v, protocol, receiptId, action, targetId, payloadSha256, approvedBy, nonce,
    issuedAtMs, expiresAtMs } = receipt;
  return JSON.stringify([v, protocol, receiptId, action, targetId, payloadSha256, approvedBy,
    nonce, issuedAtMs, expiresAtMs]);
}

function validClaims(receipt: Claims): boolean {
  return receipt.v === 1 && receipt.protocol === 'mip_appr.v1' && actions.has(receipt.action) &&
    [receipt.receiptId, receipt.targetId, receipt.approvedBy, receipt.nonce]
      .every((value) => typeof value === 'string' && value.length <= 256 && value.trim().length > 0) &&
    typeof receipt.payloadSha256 === 'string' && hexSha256.test(receipt.payloadSha256) &&
    Number.isSafeInteger(receipt.issuedAtMs) && Number.isSafeInteger(receipt.expiresAtMs) &&
    receipt.issuedAtMs >= 0 && receipt.expiresAtMs > receipt.issuedAtMs &&
    receipt.expiresAtMs - receipt.issuedAtMs <= MAX_APPROVAL_TTL_MS;
}

function signature(key: string | Buffer, claims: Claims): Buffer {
  return createHmac('sha256', key).update(canonicalClaims(claims)).digest();
}

export function signHumanApprovalReceipt(key: string | Buffer, claims: Claims): HumanApprovalReceipt {
  if (Buffer.byteLength(key) < 32 || !validClaims(claims)) throw new Error('Invalid approval key or claims');
  return { ...claims, signature: signature(key, claims).toString('hex') };
}

export class HumanApprovalVerifier {
  private readonly key: Buffer;

  constructor(key: string | Buffer, private readonly nonces: ConsumedNonceStore,
    private readonly clock: () => number = Date.now) {
    if (Buffer.byteLength(key) < 32) throw new Error('Approval key must contain at least 32 bytes');
    this.key = Buffer.from(typeof key === 'string' ? Buffer.from(key) : key);
  }

  async verifyAndConsume(raw: HumanApprovalReceipt | null | undefined,
    expected: ApprovalExpectation): Promise<ApprovalResult> {
    if (raw == null) return { ok: false, code: 'ERR_APPROVAL_REQUIRED', message: 'Human approval is required' };
    if (typeof raw !== 'object') return { ok: false, code: 'ERR_APPROVAL_INVALID', message: 'Invalid approval receipt' };
    const receipt = { ...raw };
    if (!validClaims(receipt) || typeof receipt.signature !== 'string' || !hexSha256.test(receipt.signature) ||
      !timingSafeEqual(signature(this.key, receipt), Buffer.from(receipt.signature, 'hex'))) {
      return { ok: false, code: 'ERR_APPROVAL_INVALID', message: 'Invalid approval receipt or signature' };
    }
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < receipt.issuedAtMs || now >= receipt.expiresAtMs) {
      return { ok: false, code: 'ERR_APPROVAL_EXPIRED', message: 'Approval is outside its validity window' };
    }
    if (receipt.action !== expected.action || receipt.targetId !== expected.targetId ||
      receipt.payloadSha256 !== expected.payloadSha256) {
      return { ok: false, code: 'ERR_APPROVAL_MISMATCH', message: 'Approval does not bind the requested payload' };
    }
    try {
      if (await this.nonces.consume(receipt.nonce)) return { ok: true };
      return { ok: false, code: 'ERR_APPROVAL_REPLAYED', message: 'Approval nonce has already been used' };
    } catch {
      return { ok: false, code: 'ERR_APPROVAL_STORE', message: 'Approval nonce could not be persisted' };
    }
  }

  async require(receipt: HumanApprovalReceipt | null | undefined, expected: ApprovalExpectation): Promise<void> {
    const result = await this.verifyAndConsume(receipt, expected);
    if (!result.ok) throw new ApprovalRequiredError(result.code, result.message);
  }
}
