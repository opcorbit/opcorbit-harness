import { createHash, createPublicKey, KeyObject, type KeyLike } from 'node:crypto';
import { z } from 'zod';
import { ActorIdSchema, EpochSchema, IsoTimestampSchema, SessionIdSchema, Sha256HexSchema, TenantIdSchema } from '@contracts/identity';
import { DeviceKindSchema } from '@contracts/devices-recovery';

export const CLOUD_PROTOCOL_VERSION = 1 as const;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SMALL_ORDER_ED25519_HEX = new Set('0000000000000000000000000000000000000000000000000000000000000000 0100000000000000000000000000000000000000000000000000000000000000 ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa 0000000000000000000000000000000000000000000000000000000000000080 26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05 26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85 edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'.split(' '));
const FORBIDDEN_KEY_SET = new Set('apikey secret bodytext plaintext messagebody prompt password accesstoken refreshtoken bearertoken privatekey authorization credential rawpayload'.split(' '));
export type CloudProtocolErrorCode =
  | 'INVALID_INPUT' | 'MAX_NESTING_DEPTH_EXCEEDED' | 'FORBIDDEN_PLAINTEXT_FIELD' | 'INVALID_ISSUER_FINGERPRINT' | 'INVALID_BASE64URL' | 'INVALID_DEVICE_PUBLIC_KEY' | 'DUPLICATE_ROLE_SCOPE' | 'RAW_TERMINAL_FORBIDDEN_FOR_DEVICE' | 'ROLE_SCOPE_EXCEEDS_ROLE'
  | 'INVALID_SESSION_WINDOW' | 'SESSION_TTL_EXCEEDED' | 'SESSION_EXPIRED' | 'FUTURE_ISSUED_AT' | 'ISSUER_MISMATCH' | 'TENANT_MISMATCH' | 'DEVICE_MISMATCH' | 'STALE_SESSION_EPOCH' | 'SESSION_EXCEEDS_DEVICE_TRUST'
  | 'WEAK_OR_UNSUPPORTED_ALGORITHM' | 'INVALID_NONCE' | 'INVALID_CIPHERTEXT' | 'PLAINTEXT_IN_CIPHERTEXT' | 'AAD_BINDING_MISMATCH' | 'INVALID_LOCAL_STATE' | 'INVALID_PARTITION_KEY' | 'INVALID_REVOKE_SIGNATURE'
  | 'STALE_POLICY_EPOCH_ROLLBACK' | 'STALE_CONTROL_EPOCH_ROLLBACK' | 'RECONNECT_NONCE_MISMATCH' | 'STALE_RECONNECT_PROOF' | 'INVALID_RECONNECT_SIGNATURE' | 'PUSH_ALLOWLIST_VIOLATION' | 'UNCONFIGURED_ISSUER_TRUST_ROOT';
export type CloudProtocolValidationResult<T> = { ok: true; data: T } | { ok: false; code: CloudProtocolErrorCode; message: string; details?: readonly string[] };
export type ForbidPlaintextKeys = Partial<Record<'apiKey' | 'api_key' | 'secret' | 'bodyText' | 'body_text' | 'plaintext' | 'messageBody' | 'message_body' | 'prompt' | 'password' | 'accessToken' | 'access_token' | 'refreshToken' | 'refresh_token' | 'bearerToken' | 'bearer_token' | 'privateKey' | 'private_key' | 'authorization' | 'credential' | 'rawPayload' | 'raw_payload', never>>;
export const sanitizeKeyName = (key: string): string => key.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 32) || '_';
export const failResult = (code: CloudProtocolErrorCode, message: string, details?: readonly string[]) =>
  details?.length ? ({ ok: false as const, code, message: message.slice(0, 300), details }) : ({ ok: false as const, code, message: message.slice(0, 300) });
export const failClosed = <T>(fn: () => CloudProtocolValidationResult<T>, code: CloudProtocolErrorCode = 'INVALID_INPUT'): CloudProtocolValidationResult<T> => { try { return fn(); } catch { return failResult(code, 'Untrusted input evaluation failed'); } };
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  try { const p = Object.getPrototypeOf(v); return p === Object.prototype || p === null; } catch { return false; }
}
export const scanForbiddenPlaintextKeys = (input: unknown, maxDepth = 8): CloudProtocolValidationResult<true> => failClosed(() => {
  if (!isPlainObject(input)) return failResult('INVALID_INPUT', 'Expected plain object payload');
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): CloudProtocolValidationResult<true> | null => {
    if (node === null || typeof node !== 'object') return null;
    if (depth > maxDepth) return failResult('MAX_NESTING_DEPTH_EXCEEDED', `Payload nesting depth exceeds ${maxDepth}`);
    if (seen.has(node)) return null;
    seen.add(node);
    if (Array.isArray(node)) { for (const item of node) { const r = walk(item, depth + 1); if (r) return r; } return null; }
    for (const k of Object.getOwnPropertyNames(node)) {
      if (FORBIDDEN_KEY_SET.has(k.replace(/[\s._-]+/g, '').replace(/[A-Z]/g, (c) => c.toLowerCase()))) return failResult('FORBIDDEN_PLAINTEXT_FIELD', 'Forbidden plaintext or secret field rejected', [sanitizeKeyName(k)]);
      const r = walk((node as Record<string, unknown>)[k], depth + 1); if (r) return r;
    }
    return null;
  };
  return walk(input, 0) ?? { ok: true, data: true };
});
export function parseUntrusted<T>(input: unknown, schema: z.ZodType<T>, fieldMap?: Partial<Record<string, CloudProtocolErrorCode>>): CloudProtocolValidationResult<T> {
  const scan = scanForbiddenPlaintextKeys(input); if (!scan.ok) return scan;
  const parsed = schema.safeParse(input); if (parsed.success) return { ok: true, data: parsed.data };
  const first = parsed.error.issues[0]; const key = typeof first?.path[0] === 'string' ? first.path[0] : '';
  return failResult(fieldMap?.[key] ?? (key === 'issuerFingerprint' ? 'INVALID_ISSUER_FINGERPRINT' : 'INVALID_INPUT'), first?.message ?? 'Schema validation failed');
}
export function decodeStrictBase64Url(value: unknown, opts: { minBytes: number; maxBytes: number; maxEncodedLen: number; rejectAllZero?: boolean }): CloudProtocolValidationResult<Buffer> {
  if (typeof value !== 'string' || value.length === 0 || value.length > opts.maxEncodedLen || !/^[A-Za-z0-9_-]+$/.test(value)) return failResult('INVALID_BASE64URL', 'Value is not valid unpadded base64url within size bounds');
  const buf = Buffer.from(value, 'base64url');
  if (buf.toString('base64url') !== value || buf.length < opts.minBytes || buf.length > opts.maxBytes) return failResult('INVALID_BASE64URL', 'Base64url failed canonical round-trip or byte-length bounds');
  return opts.rejectAllZero && buf.every((b) => b === 0) ? failResult('INVALID_BASE64URL', 'All-zero binary value is forbidden') : { ok: true, data: buf };
}
export function toEd25519PublicKey(key: KeyLike | string | Buffer): KeyObject | null {
  try {
    const keyObj = key instanceof KeyObject ? key : Buffer.isBuffer(key) && key.length === 32 ? createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, key]), format: 'der', type: 'spki' }) : createPublicKey(key);
    return keyObj.type === 'public' && keyObj.asymmetricKeyType === 'ed25519' ? keyObj : null;
  } catch { return null; }
}
export const DeviceIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/);
export const StrictKeyIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{3,63}$/);
export const IssuerFingerprintSchema = Sha256HexSchema.refine((v) => v !== '0'.repeat(64), 'All-zero issuerFingerprint is forbidden');
export function computeIssuerFingerprint(issuerOrigin: string, deploymentId: string): string {
  if (typeof issuerOrigin !== 'string' || typeof deploymentId !== 'string' || /[\u0000-\u001f\u007f|]/.test(issuerOrigin) || /[\u0000-\u001f\u007f|]/.test(deploymentId)) throw new Error('INVALID_ISSUER_FINGERPRINT: control characters or delimiter rejected');
  const normOrigin = issuerOrigin.trim().replace(/\/+$/, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
  const normDep = deploymentId.trim();
  if (!normOrigin || !normDep) throw new Error('INVALID_ISSUER_FINGERPRINT: issuerOrigin and deploymentId must be non-empty');
  return createHash('sha256').update(`${normOrigin}|${normDep}`, 'utf8').digest('hex');
}
export const DeviceOwnershipSchema = z.enum(['dedicated_personal', 'shared']);
export const CloudActorRoleSchema = z.enum(['owner', 'member', 'reviewer', 'readonly']);
export const CloudRoleScopeSchema = z.enum(['sync:read', 'sync:write', 'approvals:respond', 'revoke:receive', 'host:raw_terminal']);
export type DeviceKind = z.infer<typeof DeviceKindSchema>; export type DeviceOwnership = z.infer<typeof DeviceOwnershipSchema>;
export type CloudActorRole = z.infer<typeof CloudActorRoleSchema>; export type CloudRoleScope = z.infer<typeof CloudRoleScopeSchema>;
export const ROLE_MAX_SCOPES: Record<CloudActorRole, readonly CloudRoleScope[]> = {
  readonly: ['sync:read', 'revoke:receive'], reviewer: ['sync:read', 'approvals:respond', 'revoke:receive'],
  member: ['sync:read', 'sync:write', 'revoke:receive'], owner: ['sync:read', 'sync:write', 'approvals:respond', 'revoke:receive'],
};
export const defaultRoleScopesForDevice = (_deviceKind: DeviceKind, ownership: DeviceOwnership, actorRole: CloudActorRole): CloudRoleScope[] =>
  ownership === 'shared' ? ['sync:read', 'revoke:receive'] : [...ROLE_MAX_SCOPES[actorRole]];
function validateRoleScopes(deviceKind: DeviceKind, ownership: DeviceOwnership, actorRole: CloudActorRole, scopes: readonly CloudRoleScope[]): CloudProtocolValidationResult<true> {
  if (new Set(scopes).size !== scopes.length) return failResult('DUPLICATE_ROLE_SCOPE', 'Duplicate roleScope entries are forbidden');
  if (scopes.includes('host:raw_terminal')) {
    if (deviceKind !== 'desktop_tauri' || ownership !== 'dedicated_personal') return failResult('RAW_TERMINAL_FORBIDDEN_FOR_DEVICE', 'host:raw_terminal is only permitted on dedicated_personal desktop_tauri devices');
    if (actorRole !== 'owner') return failResult('ROLE_SCOPE_EXCEEDS_ROLE', 'Only owner role may request host:raw_terminal');
  }
  return scopes.every((s) => s === 'host:raw_terminal' || ROLE_MAX_SCOPES[actorRole].includes(s)) ? { ok: true, data: true } : failResult('ROLE_SCOPE_EXCEEDS_ROLE', `Scope exceeds maximum privileges for role ${actorRole}`);
}
const DEVICE_ACTOR_BASE = { protocolVersion: z.literal(CLOUD_PROTOCOL_VERSION), deviceId: DeviceIdSchema, tenantId: TenantIdSchema, actorId: ActorIdSchema, actorRole: CloudActorRoleSchema, issuerFingerprint: IssuerFingerprintSchema, deviceKind: DeviceKindSchema, ownership: DeviceOwnershipSchema, roleScope: z.array(CloudRoleScopeSchema).min(1).max(16) };
export const DeviceTrustRegistrationSchema = z.object({ ...DEVICE_ACTOR_BASE, devicePublicKey: z.string().length(43), registeredAt: IsoTimestampSchema }).strict();
export const CloudAuthSessionSchema = z.object({ ...DEVICE_ACTOR_BASE, sessionId: SessionIdSchema, policyEpoch: EpochSchema, controlEpoch: z.int().min(1), issuedAt: IsoTimestampSchema, expiresAt: IsoTimestampSchema }).strict();
export type DeviceTrustRegistration = z.infer<typeof DeviceTrustRegistrationSchema> & ForbidPlaintextKeys;
export type CloudAuthSession = z.infer<typeof CloudAuthSessionSchema> & ForbidPlaintextKeys;
export interface ValidateCloudAuthSessionOptions { nowMs?: number; maxTtlMs?: number; expectedIssuerFingerprint?: string; minPolicyEpoch?: number; minControlEpoch?: number; boundRegistration?: DeviceTrustRegistration; }
export const validateDeviceTrustRegistration = (input: unknown): CloudProtocolValidationResult<DeviceTrustRegistration> => failClosed(() => {
  const parsed = parseUntrusted(input, DeviceTrustRegistrationSchema, { devicePublicKey: 'INVALID_DEVICE_PUBLIC_KEY' }); if (!parsed.ok) return parsed;
  const d = parsed.data; const pk = decodeStrictBase64Url(d.devicePublicKey, { minBytes: 32, maxBytes: 32, maxEncodedLen: 43, rejectAllZero: true });
  if (!pk.ok || SMALL_ORDER_ED25519_HEX.has(pk.data.toString('hex')) || !toEd25519PublicKey(pk.data)) return failResult('INVALID_DEVICE_PUBLIC_KEY', 'devicePublicKey must be a valid non-small-order 32-byte Ed25519 public key');
  const sc = validateRoleScopes(d.deviceKind, d.ownership, d.actorRole, d.roleScope); return sc.ok ? { ok: true, data: d } : sc;
});
export const validateCloudAuthSession = (input: unknown, options?: ValidateCloudAuthSessionOptions): CloudProtocolValidationResult<CloudAuthSession> => failClosed(() => {
  const nowMs = options?.nowMs ?? Date.now(); const maxTtlMs = options?.maxTtlMs ?? 86_400_000;
  if (!Number.isFinite(nowMs) || nowMs <= 0 || !Number.isFinite(maxTtlMs) || maxTtlMs <= 0) return failResult('INVALID_INPUT', 'nowMs and maxTtlMs must be positive finite numbers');
  if (options?.expectedIssuerFingerprint !== undefined && !IssuerFingerprintSchema.safeParse(options.expectedIssuerFingerprint).success) return failResult('INVALID_ISSUER_FINGERPRINT', 'expectedIssuerFingerprint is invalid');
  if ((options?.minPolicyEpoch !== undefined && (!Number.isSafeInteger(options.minPolicyEpoch) || options.minPolicyEpoch < 0)) || (options?.minControlEpoch !== undefined && (!Number.isSafeInteger(options.minControlEpoch) || options.minControlEpoch < 0))) return failResult('INVALID_INPUT', 'minPolicyEpoch and minControlEpoch must be non-negative safe integers');
  const parsed = parseUntrusted(input, CloudAuthSessionSchema); if (!parsed.ok) return parsed;
  const s = parsed.data; const sc = validateRoleScopes(s.deviceKind, s.ownership, s.actorRole, s.roleScope); if (!sc.ok) return sc;
  const issuedMs = Date.parse(s.issuedAt); const expiresMs = Date.parse(s.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || !(issuedMs < expiresMs)) return failResult('INVALID_SESSION_WINDOW', 'Session issuedAt must be strictly before expiresAt');
  if (expiresMs - issuedMs > maxTtlMs) return failResult('SESSION_TTL_EXCEEDED', 'Session lifetime exceeds maxTtlMs');
  if (expiresMs <= nowMs) return failResult('SESSION_EXPIRED', 'Cloud session has expired');
  if (issuedMs > nowMs + 300_000) return failResult('FUTURE_ISSUED_AT', 'Session issuedAt exceeds allowed future clock skew');
  if (options?.expectedIssuerFingerprint && s.issuerFingerprint !== options.expectedIssuerFingerprint) return failResult('ISSUER_MISMATCH', 'Session issuerFingerprint mismatch');
  if ((options?.minPolicyEpoch !== undefined && s.policyEpoch < options.minPolicyEpoch) || (options?.minControlEpoch !== undefined && s.controlEpoch < options.minControlEpoch)) return failResult('STALE_SESSION_EPOCH', 'Session epoch is below local minimum watermark');
  if (options?.boundRegistration !== undefined) {
    const reg = validateDeviceTrustRegistration(options.boundRegistration); if (!reg.ok) return reg;
    const r = reg.data;
    if (s.tenantId !== r.tenantId || s.actorId !== r.actorId || s.actorRole !== r.actorRole || s.issuerFingerprint !== r.issuerFingerprint || s.deviceId !== r.deviceId || s.deviceKind !== r.deviceKind || s.ownership !== r.ownership || !s.roleScope.every((x) => r.roleScope.includes(x))) return failResult('SESSION_EXCEEDS_DEVICE_TRUST', 'Session identity or scopes exceed bound DeviceTrustRegistration');
  }
  return { ok: true, data: s };
});
