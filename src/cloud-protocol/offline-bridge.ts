import type { KeyLike } from 'node:crypto';
import { CLOUD_PROTOCOL_VERSION, failClosed, validateCloudAuthSession, validateDeviceTrustRegistration, type CloudAuthSession, type CloudProtocolErrorCode, type CloudProtocolValidationResult, type DeviceTrustRegistration, type ValidateCloudAuthSessionOptions } from './auth-trust';
import { createNonceTrackingSyncEnvelopeValidator, type EncryptedSyncEnvelope } from './sync-envelope';
import { evaluateOfflineReconnectGate, evaluateRevokeBroadcast, validateRedactedPushPayload, type EvaluateOfflineReconnectOptions, type OfflineReconnectDecision, type RedactedPushPayload, type RevokeBroadcastDecision } from './revoke-push';

export type CloudBridgeMode = 'local_offline' | 'cloud_connected';
export interface CloudBridgeStatus { mode: CloudBridgeMode; configured: boolean; networkEnabled: boolean; protocolVersion: typeof CLOUD_PROTOCOL_VERSION; }
export type CloudBridgeCallResult<T> = { ok: true; mode: CloudBridgeMode; persistedLocallyOnly: boolean; data: T } | { ok: false; mode: CloudBridgeMode; code: CloudProtocolErrorCode; message: string; details?: readonly string[] };
export interface CloudProtocolBridge {
  readonly mode: CloudBridgeMode;
  getStatus(): CloudBridgeStatus;
  registerDeviceTrust(input: unknown): CloudBridgeCallResult<DeviceTrustRegistration>;
  validateSession(input: unknown, options?: ValidateCloudAuthSessionOptions): CloudBridgeCallResult<CloudAuthSession>;
  pushSyncEnvelope(input: unknown): CloudBridgeCallResult<EncryptedSyncEnvelope>;
  handleRevokeBroadcast(input: unknown, localState: unknown): CloudBridgeCallResult<RevokeBroadcastDecision>;
  verifyOfflineReconnect(proofInput: unknown, localState: unknown, options: Omit<EvaluateOfflineReconnectOptions, 'issuerPublicKey'>): CloudBridgeCallResult<OfflineReconnectDecision>;
  prepareRedactedPush(input: unknown): CloudBridgeCallResult<RedactedPushPayload>;
}
export interface LocalOfflineCloudBridgeOptions { trustedIssuerPublicKey?: KeyLike | string | Buffer; }
export class LocalOfflineCloudBridge implements CloudProtocolBridge {
  readonly mode = 'local_offline' as const; private readonly trustedIssuerPublicKey?: KeyLike | string | Buffer;
  readonly #validateSyncEnvelope = createNonceTrackingSyncEnvelopeValidator();
  constructor(options?: LocalOfflineCloudBridgeOptions) { const k = options?.trustedIssuerPublicKey; this.trustedIssuerPublicKey = Buffer.isBuffer(k) ? Buffer.from(k) : k; }
  getStatus(): CloudBridgeStatus { return { mode: this.mode, configured: false, networkEnabled: false, protocolVersion: CLOUD_PROTOCOL_VERSION }; }
  private wrap<T>(res: CloudProtocolValidationResult<T>): CloudBridgeCallResult<T> { return res.ok ? { ok: true, mode: this.mode, persistedLocallyOnly: true, data: res.data } : { ok: false, mode: this.mode, code: res.code, message: res.message, ...(res.details ? { details: res.details } : {}) }; }
  private withTrustRoot<T>(fn: (key: KeyLike | string | Buffer) => CloudProtocolValidationResult<T>): CloudBridgeCallResult<T> { return this.trustedIssuerPublicKey ? this.wrap(failClosed(() => fn(this.trustedIssuerPublicKey!))) : { ok: false, mode: this.mode, code: 'UNCONFIGURED_ISSUER_TRUST_ROOT', message: 'Issuer public key trust root is not configured for offline verification' }; }
  registerDeviceTrust(input: unknown) { return this.wrap(validateDeviceTrustRegistration(input)); }
  validateSession(input: unknown, options?: ValidateCloudAuthSessionOptions) { return this.wrap(validateCloudAuthSession(input, options)); }
  pushSyncEnvelope(input: unknown) { return this.wrap(this.#validateSyncEnvelope(input)); }
  handleRevokeBroadcast(input: unknown, localState: unknown) { return this.withTrustRoot((issuerPublicKey) => evaluateRevokeBroadcast(input, localState, { issuerPublicKey })); }
  verifyOfflineReconnect(proofInput: unknown, localState: unknown, options: Omit<EvaluateOfflineReconnectOptions, 'issuerPublicKey'>) { return this.withTrustRoot((issuerPublicKey) => evaluateOfflineReconnectGate(proofInput, localState, { ...options, issuerPublicKey })); }
  prepareRedactedPush(input: unknown) { return this.wrap(validateRedactedPushPayload(input)); }
}
export const createDefaultCloudProtocolBridge = (adapter?: CloudProtocolBridge): CloudProtocolBridge => adapter ?? new LocalOfflineCloudBridge();
