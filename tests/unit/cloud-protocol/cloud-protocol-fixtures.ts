import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import {
  CLOUD_PROTOCOL_VERSION,
  computeIssuerFingerprint,
  serializeCloudRevokeBroadcastSigningPayload,
  serializeReconnectEpochProofSigningPayload,
  type CloudAuthSession,
  type CloudRevokeBroadcast,
  type DeviceTrustRegistration,
  type LocalEpochState,
  type RedactedPushPayload,
  type ServerReconnectEpochProof,
} from '@/cloud-protocol';

export const NOW = Date.parse('2026-12-29T12:00:00.000Z');
export const iso = (offset = 0) => new Date(NOW + offset).toISOString();
export const ISSUER = computeIssuerFingerprint('https://issuer.example.test', 'test-deployment');
export const OTHER_ISSUER = computeIssuerFingerprint('https://issuer.example.test', 'other-deployment');
export const TENANT = 'tenant_airgap_01';
export const OTHER_TENANT = 'tenant_airgap_02';
export const DEVICE = 'device_airgap_01';
export const OTHER_DEVICE = 'device_airgap_02';
export const KEY_ID = 'key_airgap_01';
export const NONCE = 'reconnect_challenge_fixture_01';

function testSigningKey(label: string) {
  // Public fixture inputs produce reproducible test keys and carry no credentials.
  const seed = createHash('sha256').update(label).digest();
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}

const issuerSigningKey = testSigningKey('airgap fixture issuer');
export const issuerPublicKey = createPublicKey(issuerSigningKey);
const devicePublicKey = createPublicKey(testSigningKey('airgap fixture device'));

export const identity = {
  protocolVersion: CLOUD_PROTOCOL_VERSION,
  tenantId: TENANT,
  issuerFingerprint: ISSUER,
  deviceId: DEVICE,
  actorId: 'actor_airgap_owner',
  actorRole: 'owner',
  deviceKind: 'desktop_tauri',
  ownership: 'dedicated_personal',
  roleScope: ['sync:read', 'revoke:receive'],
} satisfies Omit<DeviceTrustRegistration, 'devicePublicKey' | 'registeredAt'>;

export const registration: DeviceTrustRegistration = {
  ...identity,
  devicePublicKey: devicePublicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url'),
  registeredAt: iso(-60_000),
};

export const session: CloudAuthSession = {
  ...identity,
  sessionId: 'sess_airgap_fixture_01',
  policyEpoch: 5,
  controlEpoch: 5,
  issuedAt: iso(-1_000),
  expiresAt: iso(30_000),
};

export const local: LocalEpochState = {
  tenantId: TENANT,
  issuerFingerprint: ISSUER,
  deviceId: DEVICE,
  policyEpoch: 5,
  controlEpoch: 5,
};

export const redactedPush: RedactedPushPayload = {
  protocolVersion: CLOUD_PROTOCOL_VERSION,
  pushId: 'push_01234567',
  tenantId: TENANT,
  targetDeviceId: DEVICE,
  eventType: 'revoke_alert',
  policyEpoch: 6,
  controlEpoch: 7,
  badgeCount: 0,
  sentAt: iso(),
};

const signingFields = {
  protocolVersion: CLOUD_PROTOCOL_VERSION,
  issuerFingerprint: ISSUER,
  tenantId: TENANT,
  signatureAlg: 'Ed25519',
  keyId: KEY_ID,
} as const;

export function signedRevoke(overrides: Partial<Omit<CloudRevokeBroadcast, 'signature'>> = {}): CloudRevokeBroadcast {
  const payload: Omit<CloudRevokeBroadcast, 'signature'> = {
    ...signingFields,
    revokeOperationId: 'revop_01234567',
    partitionKey: `${TENANT}:*`,
    policyEpoch: 6,
    controlEpoch: 7,
    reasonCode: 'policy_revoked',
    requireScreenClear: true,
    issuedAt: iso(),
    ...overrides,
  };
  return {
    ...payload,
    signature: sign(null, serializeCloudRevokeBroadcastSigningPayload(payload), issuerSigningKey).toString('base64url'),
  };
}

export function signedProof(overrides: Partial<Omit<ServerReconnectEpochProof, 'signature'>> = {}): ServerReconnectEpochProof {
  const payload: Omit<ServerReconnectEpochProof, 'signature'> = {
    ...signingFields,
    receiptId: 'rcpt_epoch_airgap_fixture',
    deviceId: DEVICE,
    nonce: NONCE,
    observedPolicyEpoch: 6,
    observedControlEpoch: 7,
    derivedLocally: false,
    serverHttpStatus: 200,
    checkedAt: iso(),
    ...overrides,
  };
  return {
    ...payload,
    signature: sign(null, serializeReconnectEpochProofSigningPayload(payload), issuerSigningKey).toString('base64url'),
  };
}
