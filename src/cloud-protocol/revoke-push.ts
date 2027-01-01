import { verify, type KeyLike } from 'node:crypto';
import { z } from 'zod';
import { ControlEpochPartitionKeySchema } from '@contracts/authorization';
import { EpochSchema, IsoTimestampSchema, TenantIdSchema } from '@contracts/identity';
import { CLOUD_PROTOCOL_VERSION, decodeStrictBase64Url, DeviceIdSchema, failClosed, failResult, hasCredentialShape, isPlainObject, IssuerFingerprintSchema, parseUntrusted, sanitizeKeyName, StrictKeyIdSchema, toEd25519PublicKey, zodErrorToFail, type CloudProtocolValidationResult, type ForbidPlaintextKeys } from './auth-trust';

// Exact 6-value match to desktop auth_state.rs:82-89 (do not alias ControlRevocationReasonSchema).
export const CLOUD_REVOKE_REASON_CODES = ['user_stop_or_plan_only', 'emergency_revoke', 'session_expired', 'policy_revoked', 'operator_sign_out', 'other_revoke'] as const;
export const CloudRevokeReasonCodeSchema = z.enum(CLOUD_REVOKE_REASON_CODES);
export type CloudRevokeReasonCode = z.infer<typeof CloudRevokeReasonCodeSchema>;
const RevokeOpIdSchema = z.string().regex(/^revop_[0-9a-f]{8,64}$/);
export const LocalEpochStateSchema = z.object({ issuerFingerprint: IssuerFingerprintSchema, tenantId: TenantIdSchema, deviceId: DeviceIdSchema, policyEpoch: EpochSchema, controlEpoch: EpochSchema, lastAppliedRevokeOperationId: RevokeOpIdSchema.optional() }).strict();
export type LocalEpochState = z.infer<typeof LocalEpochStateSchema>;
const SIGNED_BASE = { protocolVersion: z.literal(CLOUD_PROTOCOL_VERSION), issuerFingerprint: IssuerFingerprintSchema, tenantId: TenantIdSchema, signatureAlg: z.literal('Ed25519'), keyId: StrictKeyIdSchema, signature: z.string().length(86) };
export const CloudRevokeBroadcastSchema = z.object({ ...SIGNED_BASE, revokeOperationId: RevokeOpIdSchema, partitionKey: ControlEpochPartitionKeySchema, targetDeviceId: DeviceIdSchema.optional(), policyEpoch: z.int().min(1), controlEpoch: z.int().min(1), reasonCode: CloudRevokeReasonCodeSchema, issuedAt: IsoTimestampSchema, requireScreenClear: z.literal(true) }).strict();
export type CloudRevokeBroadcast = z.infer<typeof CloudRevokeBroadcastSchema> & ForbidPlaintextKeys;
export interface RevokeBroadcastDecision { action: 'noop_already_at_epoch' | 'noop_other_device' | 'revoke_and_clear_screen'; clearClientCache: boolean; nextPolicyEpoch: number; nextControlEpoch: number; appliedRevokeOperationId?: string; broadcast: CloudRevokeBroadcast; }
export const ServerReconnectEpochProofSchema = z.object({ ...SIGNED_BASE, receiptId: z.string().regex(/^(?:rcpt_epoch_|epoch_)[A-Za-z0-9_-]{8,64}$/), deviceId: DeviceIdSchema, nonce: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/), observedPolicyEpoch: EpochSchema, observedControlEpoch: z.int().min(1), derivedLocally: z.literal(false), serverHttpStatus: z.literal(200), checkedAt: IsoTimestampSchema }).strict();
export type ServerReconnectEpochProof = z.infer<typeof ServerReconnectEpochProofSchema> & ForbidPlaintextKeys;
export interface OfflineReconnectDecision { action: 'resume_sync' | 'invalidate_and_resync'; clearClientCache: boolean; nextPolicyEpoch: number; nextControlEpoch: number; proof: ServerReconnectEpochProof; }
export interface EvaluateOfflineReconnectOptions { issuerPublicKey: KeyLike | string | Buffer; expectedNonce: string; nowMs?: number; maxProofAgeMs?: number; }
export const REDACTED_PUSH_ALLOWED_FIELDS = ['protocolVersion', 'pushId', 'tenantId', 'targetDeviceId', 'eventType', 'policyEpoch', 'controlEpoch', 'badgeCount', 'sentAt'] as const;
const REDACTED_PUSH_ALLOWED_SET = new Set<string>(REDACTED_PUSH_ALLOWED_FIELDS);
export const PushIdSchema = z.string().regex(/^push_[0-9a-f]{8,64}$/);
export const RedactedPushEventTypeSchema = z.enum(['sync_wake', 'approval_pending', 'revoke_alert']);
export type RedactedPushEventType = z.infer<typeof RedactedPushEventTypeSchema>;
const UNSAFE_PUSH_STRING = 'Push string contains a credential shape or control character';
const SafePushStringSchema = z.string().refine(
  (value) => !/[\u0000-\u001f\u007f]/.test(value) && !hasCredentialShape(value),
  UNSAFE_PUSH_STRING,
);
export const RedactedPushPayloadSchema = z.object({
  protocolVersion: z.literal(CLOUD_PROTOCOL_VERSION),
  pushId: SafePushStringSchema.pipe(PushIdSchema),
  tenantId: SafePushStringSchema.pipe(TenantIdSchema),
  targetDeviceId: SafePushStringSchema.pipe(DeviceIdSchema),
  eventType: SafePushStringSchema.pipe(RedactedPushEventTypeSchema),
  policyEpoch: EpochSchema,
  controlEpoch: z.int().min(1),
  badgeCount: z.int().min(0).max(9999),
  sentAt: SafePushStringSchema.pipe(IsoTimestampSchema),
}).strict();
export type RedactedPushPayload = z.infer<typeof RedactedPushPayloadSchema> & ForbidPlaintextKeys;
const encodeSigning = (domain: string, obj: Record<string, unknown>, keys: readonly string[]): Buffer => Buffer.from([domain, ...keys.map((k) => { const v = String(obj[k] ?? ''); if (/[\r\n]/.test(v)) throw new Error('INVALID_SIGNING_FIELD'); return `${k}=${v}`; })].join('\n') + '\n', 'utf8');
export const serializeCloudRevokeBroadcastSigningPayload = (b: Omit<CloudRevokeBroadcast, 'signature'>): Buffer => encodeSigning('opcorbit.cloud.revoke.broadcast.v1', b, ['protocolVersion', 'revokeOperationId', 'issuerFingerprint', 'tenantId', 'partitionKey', 'targetDeviceId', 'policyEpoch', 'controlEpoch', 'reasonCode', 'issuedAt', 'requireScreenClear', 'signatureAlg', 'keyId']);
export const serializeReconnectEpochProofSigningPayload = (p: Omit<ServerReconnectEpochProof, 'signature'>): Buffer => encodeSigning('opcorbit.cloud.reconnect.epoch-proof.v1', p, ['protocolVersion', 'receiptId', 'issuerFingerprint', 'tenantId', 'deviceId', 'nonce', 'observedPolicyEpoch', 'observedControlEpoch', 'derivedLocally', 'serverHttpStatus', 'checkedAt', 'signatureAlg', 'keyId']);
function verifyEd25519(payload: Buffer, sigB64: string, key: KeyLike | string | Buffer): boolean {
  const sig = decodeStrictBase64Url(sigB64, { minBytes: 64, maxBytes: 64, maxEncodedLen: 86, rejectAllZero: true });
  const keyObj = sig.ok ? toEd25519PublicKey(key) : null;
  if (!sig.ok || !keyObj) return false; try { return verify(null, payload, keyObj, sig.data); } catch { return false; }
}
const parseLocalState = (localState: unknown): CloudProtocolValidationResult<LocalEpochState> => {
  if (!isPlainObject(localState)) return failResult('INVALID_LOCAL_STATE', 'localState must be a plain object');
  const res = LocalEpochStateSchema.safeParse(localState); return res.success ? { ok: true, data: res.data } : zodErrorToFail(res.error, 'INVALID_LOCAL_STATE', { issuerFingerprint: 'INVALID_LOCAL_STATE' });
};
function compareEpochTuple(inP: number, inC: number, l: LocalEpochState): CloudProtocolValidationResult<'equal' | 'advanced'> {
  if (inP < l.policyEpoch) return failResult('STALE_POLICY_EPOCH_ROLLBACK', 'Incoming policyEpoch regresses behind local watermark');
  if (inC < l.controlEpoch) return failResult('STALE_CONTROL_EPOCH_ROLLBACK', 'Incoming controlEpoch regresses behind local watermark');
  return { ok: true, data: inP === l.policyEpoch && inC === l.controlEpoch ? 'equal' : 'advanced' };
}
const checkIssuerTenant = (m: { issuerFingerprint: string; tenantId: string }, l: LocalEpochState) =>
  m.issuerFingerprint !== l.issuerFingerprint ? failResult('ISSUER_MISMATCH', 'Issuer fingerprint mismatch') : m.tenantId !== l.tenantId ? failResult('TENANT_MISMATCH', 'Tenant ID mismatch') : null;
export const evaluateRevokeBroadcast = (input: unknown, localState: unknown, options: { issuerPublicKey: KeyLike | string | Buffer }): CloudProtocolValidationResult<RevokeBroadcastDecision> => failClosed<RevokeBroadcastDecision>(() => {
  const loc = parseLocalState(localState); if (!loc.ok) return loc;
  const parsed = parseUntrusted(input, CloudRevokeBroadcastSchema, { signature: 'INVALID_REVOKE_SIGNATURE', partitionKey: 'INVALID_PARTITION_KEY' }); if (!parsed.ok) return parsed;
  const b = parsed.data; const l = loc.data;
  if (!b.partitionKey.startsWith(`${b.tenantId}:`)) return failResult('INVALID_PARTITION_KEY', 'partitionKey tenant prefix mismatch');
  const idErr = checkIssuerTenant(b, l); if (idErr) return idErr;
  if (!verifyEd25519(serializeCloudRevokeBroadcastSigningPayload(b), b.signature, options.issuerPublicKey)) return failResult('INVALID_REVOKE_SIGNATURE', 'Revoke broadcast Ed25519 signature verification failed');
  const cmp = compareEpochTuple(b.policyEpoch, b.controlEpoch, l); if (!cmp.ok) return cmp;
  if (b.targetDeviceId !== undefined && b.targetDeviceId !== l.deviceId) return { ok: true, data: { action: 'noop_other_device', clearClientCache: false, nextPolicyEpoch: b.policyEpoch, nextControlEpoch: b.controlEpoch, broadcast: b } };
  if (cmp.data === 'equal' && l.lastAppliedRevokeOperationId === b.revokeOperationId) return { ok: true, data: { action: 'noop_already_at_epoch', clearClientCache: false, nextPolicyEpoch: b.policyEpoch, nextControlEpoch: b.controlEpoch, broadcast: b } };
  return { ok: true, data: { action: 'revoke_and_clear_screen', clearClientCache: true, nextPolicyEpoch: b.policyEpoch, nextControlEpoch: b.controlEpoch, appliedRevokeOperationId: b.revokeOperationId, broadcast: b } };
});
export const evaluateOfflineReconnectGate = (proofInput: unknown, localState: unknown, options: EvaluateOfflineReconnectOptions): CloudProtocolValidationResult<OfflineReconnectDecision> => failClosed(() => {
  const loc = parseLocalState(localState); if (!loc.ok) return loc;
  const nowMs = options.nowMs ?? Date.now(); const maxProofAgeMs = options.maxProofAgeMs ?? 300_000;
  if (!Number.isFinite(nowMs) || nowMs <= 0 || !Number.isFinite(maxProofAgeMs) || maxProofAgeMs <= 0) return failResult('INVALID_INPUT', 'nowMs and maxProofAgeMs must be positive finite numbers');
  if (typeof options.expectedNonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(options.expectedNonce)) return failResult('RECONNECT_NONCE_MISMATCH', 'expectedNonce is invalid');
  const parsed = parseUntrusted(proofInput, ServerReconnectEpochProofSchema, { signature: 'INVALID_RECONNECT_SIGNATURE', nonce: 'RECONNECT_NONCE_MISMATCH' }); if (!parsed.ok) return parsed;
  const p = parsed.data; const l = loc.data;
  if (p.nonce !== options.expectedNonce) return failResult('RECONNECT_NONCE_MISMATCH', 'Reconnect proof nonce does not match expectedNonce');
  const checkedMs = Date.parse(p.checkedAt);
  if (!Number.isFinite(checkedMs) || checkedMs > nowMs + 300_000 || nowMs - checkedMs > maxProofAgeMs) return failResult('STALE_RECONNECT_PROOF', 'Reconnect proof checkedAt is outside allowed freshness window');
  if (!verifyEd25519(serializeReconnectEpochProofSigningPayload(p), p.signature, options.issuerPublicKey)) return failResult('INVALID_RECONNECT_SIGNATURE', 'Reconnect proof Ed25519 signature verification failed');
  const idErr = checkIssuerTenant(p, l); if (idErr) return idErr;
  if (p.deviceId !== l.deviceId) return failResult('DEVICE_MISMATCH', 'Reconnect proof deviceId mismatch');
  const cmp = compareEpochTuple(p.observedPolicyEpoch, p.observedControlEpoch, l); if (!cmp.ok) return cmp;
  const stale = cmp.data === 'advanced';
  return { ok: true, data: { action: stale ? 'invalidate_and_resync' : 'resume_sync', clearClientCache: stale, nextPolicyEpoch: p.observedPolicyEpoch, nextControlEpoch: p.observedControlEpoch, proof: p } };
});
export const validateRedactedPushPayload = (input: unknown): CloudProtocolValidationResult<RedactedPushPayload> => failClosed(() => {
  if (!isPlainObject(input)) return failResult('INVALID_INPUT', 'Expected plain object push payload');
  const extra = Object.getOwnPropertyNames(input).filter((k) => !REDACTED_PUSH_ALLOWED_SET.has(k));
  if (extra.length > 0) {
    const safeKeys = extra.slice(0, 8).map((key) => {
      const stripped = key.replace(/[\u0000-\u001f\u007f]/g, '');
      const sanitized = sanitizeKeyName(key);
      return hasCredentialShape(key) || hasCredentialShape(stripped) || hasCredentialShape(sanitized) ? '_' : sanitized;
    });
    return failResult('PUSH_ALLOWLIST_VIOLATION', 'Push payload contains fields outside strict redacted allowlist', safeKeys);
  }
  const parsed = RedactedPushPayloadSchema.safeParse(input);
  if (parsed.success) return { ok: true, data: parsed.data };
  if (parsed.error.issues.some((issue) => issue.message === UNSAFE_PUSH_STRING)) return failResult('PUSH_ALLOWLIST_VIOLATION', UNSAFE_PUSH_STRING);
  return zodErrorToFail(parsed.error);
});
