import { z } from 'zod';
import { EpochSchema, TenantIdSchema } from '@contracts/identity';
import { CLOUD_PROTOCOL_VERSION, decodeStrictBase64Url, failClosed, failResult, isPlainObject, IssuerFingerprintSchema, parseUntrusted, scanForbiddenPlaintextKeys, StrictKeyIdSchema, type CloudProtocolValidationResult, type ForbidPlaintextKeys } from './auth-trust';

// Prefer XCHACHA20-POLY1305 for multi-device offline 192-bit nonce safety.
export const ALLOWED_E2EE_ALGORITHMS = ['AES-256-GCM', 'XCHACHA20-POLY1305'] as const;
export const E2eeAlgorithmSchema = z.enum(ALLOWED_E2EE_ALGORITHMS);
export type E2eeAlgorithm = z.infer<typeof E2eeAlgorithmSchema>;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const CTRL_TEST_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const CTRL_STRIP_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const SENSITIVE_TEXT_RE = /(?:api[_-]?key|body[_-]?text|private[_-]?key|bearer\s+|secret)/i;
export const EncryptedSyncEnvelopeSchema = z.object({
  protocolVersion: z.literal(CLOUD_PROTOCOL_VERSION), algorithm: E2eeAlgorithmSchema, keyId: StrictKeyIdSchema, tenantId: TenantIdSchema,
  issuerFingerprint: IssuerFingerprintSchema, entityType: z.string().regex(/^[a-z][a-z0-9_]{1,47}$/), entityId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  entityVersion: z.int().min(1), policyEpoch: EpochSchema, idempotencyKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/),
  nonce: z.string().min(16).max(32), ciphertext: z.string().min(23).max(1_398_102), aad: z.string().min(1).max(2048),
}).strict();
export type EncryptedSyncEnvelope = z.infer<typeof EncryptedSyncEnvelopeSchema> & ForbidPlaintextKeys;
export type SyncEnvelopeAadMetadata = Pick<EncryptedSyncEnvelope, 'protocolVersion' | 'algorithm' | 'keyId' | 'tenantId' | 'issuerFingerprint' | 'entityType' | 'entityId' | 'entityVersion' | 'policyEpoch' | 'idempotencyKey'>;
export function buildCanonicalSyncAad(m: SyncEnvelopeAadMetadata): string {
  const fields = ['opcorbit.cloud.sync.aad.v1', String(m.protocolVersion), m.algorithm, m.keyId, m.tenantId, m.issuerFingerprint, m.entityType, m.entityId, String(m.entityVersion), String(m.policyEpoch), m.idempotencyKey];
  return Buffer.from(fields.map((s) => `${Buffer.byteLength(s, 'utf8')}:${s}`).join('\n'), 'utf8').toString('base64url');
}
const tryUtf8 = (buf: Uint8Array): string | null => { try { return UTF8_FATAL.decode(buf); } catch { return null; } };
function looksLikePlaintext(bytes: Buffer): boolean {
  const text = tryUtf8(bytes);
  if (text !== null) {
    if (!CTRL_TEST_RE.test(text) || SENSITIVE_TEXT_RE.test(text)) return true;
    const strippedBytes = Buffer.byteLength(text.replace(CTRL_STRIP_RE, ''), 'utf8');
    if (strippedBytes >= 16 && strippedBytes / bytes.length >= 0.85) return true;
    const noNul = text.replace(/\u0000/g, '').trim();
    if (noNul.startsWith('{') || noNul.startsWith('[')) { try { const p = JSON.parse(noNul); if (p !== null && typeof p === 'object') return true; } catch { /* not json */ } }
    return false;
  }
  let printable = 0; for (const b of bytes) if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) printable += 1;
  if (printable / bytes.length >= 0.9) return true;
  return [bytes.subarray(0, -1), bytes.subarray(0, -2), bytes.subarray(1), bytes.subarray(2), bytes.subarray(1, -1)].some((s) => { const sub = s.length >= 16 ? tryUtf8(s) : null; return sub !== null && !CTRL_TEST_RE.test(sub); });
}
export const validateEncryptedSyncEnvelope = (input: unknown): CloudProtocolValidationResult<EncryptedSyncEnvelope> => failClosed(() => {
  if (!isPlainObject(input)) return failResult('INVALID_INPUT', 'Expected plain object envelope');
  const scan = scanForbiddenPlaintextKeys(input); if (!scan.ok) return scan;
  if (typeof input.algorithm !== 'string' || !(ALLOWED_E2EE_ALGORITHMS as readonly string[]).includes(input.algorithm)) return failResult('WEAK_OR_UNSUPPORTED_ALGORITHM', 'Only AES-256-GCM and XCHACHA20-POLY1305 are allowed');
  const parsed = parseUntrusted(input, EncryptedSyncEnvelopeSchema, { nonce: 'INVALID_NONCE', ciphertext: 'INVALID_CIPHERTEXT', aad: 'AAD_BINDING_MISMATCH' }); if (!parsed.ok) return parsed;
  const e = parsed.data; const nb = e.algorithm === 'AES-256-GCM' ? 12 : 24;
  if (!decodeStrictBase64Url(e.nonce, { minBytes: nb, maxBytes: nb, maxEncodedLen: nb === 12 ? 16 : 32, rejectAllZero: true }).ok) return failResult('INVALID_NONCE', `Nonce must be canonical non-zero ${nb}-byte base64url`);
  const ct = decodeStrictBase64Url(e.ciphertext, { minBytes: 17, maxBytes: 1_048_576, maxEncodedLen: 1_398_102, rejectAllZero: true });
  if (!ct.ok) return failResult('INVALID_CIPHERTEXT', 'Ciphertext must be canonical non-zero 17..1048576-byte base64url');
  if (looksLikePlaintext(ct.data)) return failResult('PLAINTEXT_IN_CIPHERTEXT', 'Unencrypted plaintext payload rejected in ciphertext');
  if (!decodeStrictBase64Url(e.aad, { minBytes: 1, maxBytes: 1536, maxEncodedLen: 2048 }).ok || e.aad !== buildCanonicalSyncAad(e)) return failResult('AAD_BINDING_MISMATCH', 'Envelope AAD does not match canonical metadata binding');
  return { ok: true, data: e };
});
