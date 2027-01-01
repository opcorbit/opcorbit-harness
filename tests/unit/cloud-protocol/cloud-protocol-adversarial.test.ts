import { describe, expect, it } from 'vitest';
import * as cloud from '@/cloud-protocol';
import { installLoopbackProbe } from '../../acceptance/airgap-n1x/loopback-probe';
import {
  DEVICE, ISSUER, KEY_ID, NONCE, NOW, OTHER_DEVICE, OTHER_ISSUER, OTHER_TENANT, TENANT,
  iso, issuerPublicKey, local, redactedPush, registration, session, signedProof, signedRevoke,
} from './cloud-protocol-fixtures';

const issuerOptions = { issuerPublicKey };
const reconnectOptions = { ...issuerOptions, expectedNonce: NONCE, nowMs: NOW };
const authOptions = { nowMs: NOW, expectedIssuerFingerprint: ISSUER, boundRegistration: registration };
const privateText = 'synthetic confidential opportunity narrative';
const exactPushFields = [
  'protocolVersion', 'pushId', 'tenantId', 'targetDeviceId', 'eventType',
  'policyEpoch', 'controlEpoch', 'badgeCount', 'sentAt',
] as const;

function expectRejected(result: { ok: boolean }, code: cloud.CloudProtocolErrorCode, inputText?: string) {
  expect(result).toMatchObject({ ok: false, code });
  if (inputText) {
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(JSON.stringify(inputText).slice(1, -1));
    expect(serialized).not.toContain(Buffer.from(inputText).toString('base64url'));
  }
}

function envelope(
  algorithm: cloud.E2eeAlgorithm = 'AES-256-GCM',
  overrides: Partial<cloud.SyncEnvelopeAadMetadata> = {},
): cloud.EncryptedSyncEnvelope {
  const metadata: cloud.SyncEnvelopeAadMetadata = {
    protocolVersion: cloud.CLOUD_PROTOCOL_VERSION,
    algorithm,
    keyId: KEY_ID,
    tenantId: TENANT,
    issuerFingerprint: ISSUER,
    entityType: 'opportunity_summary',
    entityId: 'opportunity_fixture_01',
    entityVersion: 1,
    policyEpoch: 5,
    idempotencyKey: 'idem-0001',
    ...overrides,
  };
  // Opaque parser fixture. These tests exercise envelope validation, not decryption.
  return {
    ...metadata,
    nonce: Buffer.alloc(algorithm === 'AES-256-GCM' ? 12 : 24, 0x52).toString('base64url'),
    ciphertext: Buffer.alloc(32, 0xd5).toString('base64url'),
    aad: cloud.buildCanonicalSyncAad(metadata),
  };
}

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

describe('P8 device trust and signed control messages', () => {
  it('rejects invalid device public key sizes and previously published small-order encodings', () => {
    expect(cloud.validateDeviceTrustRegistration(registration)).toEqual({ ok: true, data: registration });
    for (const size of [0, 1, 30, 31, 33, 44, 64]) {
      expectRejected(cloud.validateDeviceTrustRegistration({
        ...registration, devicePublicKey: Buffer.alloc(size, 0x23).toString('base64url'),
      }), 'INVALID_DEVICE_PUBLIC_KEY');
    }

    // Known negative public-key vectors also used by the baseline protocol suite.
    const smallOrder = [
      '00'.repeat(32),
      '01' + '00'.repeat(31),
      '00'.repeat(31) + '80',
      'ec' + 'ff'.repeat(30) + '7f',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
    ];
    const revoke = signedRevoke();
    const proof = signedProof();
    for (const encoded of smallOrder) {
      const raw = Buffer.from(encoded, 'hex');
      expect(raw).toHaveLength(32);
      expectRejected(cloud.validateDeviceTrustRegistration({
        ...registration, devicePublicKey: raw.toString('base64url'),
      }), 'INVALID_DEVICE_PUBLIC_KEY');
      expectRejected(cloud.evaluateRevokeBroadcast(revoke, local, { issuerPublicKey: raw }), 'INVALID_REVOKE_SIGNATURE');
      expectRejected(cloud.evaluateOfflineReconnectGate(proof, local, {
        ...reconnectOptions, issuerPublicKey: raw,
      }), 'INVALID_RECONNECT_SIGNATURE');
    }
  });

  it('checks session time, issuer, tenant, device, and scopes against bound registration', () => {
    expect(cloud.validateCloudAuthSession(session, authOptions)).toEqual({ ok: true, data: session });
    const cases = [
      [{ expiresAt: iso() }, 'SESSION_EXPIRED'],
      [{ issuedAt: iso(300_001), expiresAt: iso(301_000) }, 'FUTURE_ISSUED_AT'],
      [{ expiresAt: session.issuedAt }, 'INVALID_SESSION_WINDOW'],
      [{ expiresAt: iso(86_400_000) }, 'SESSION_TTL_EXCEEDED'],
      [{ issuerFingerprint: OTHER_ISSUER }, 'ISSUER_MISMATCH'],
      [{ issuer_fingerprint: OTHER_ISSUER }, 'INVALID_INPUT'],
      [{ tenantId: OTHER_TENANT }, 'SESSION_EXCEEDS_DEVICE_TRUST'],
      [{ deviceId: OTHER_DEVICE }, 'SESSION_EXCEEDS_DEVICE_TRUST'],
      [{ actorRole: 'member' }, 'SESSION_EXCEEDS_DEVICE_TRUST'],
      [{ roleScope: ['sync:read', 'sync:write'] }, 'SESSION_EXCEEDS_DEVICE_TRUST'],
      [{ roleScope: ['sync:read', 'sync:read'] }, 'DUPLICATE_ROLE_SCOPE'],
    ] as const;
    for (const [overrides, code] of cases) {
      expectRejected(cloud.validateCloudAuthSession({ ...session, ...overrides }, authOptions), code);
    }

    const allowed = {
      owner: ['sync:read', 'sync:write', 'approvals:respond', 'revoke:receive', 'host:raw_terminal'],
      member: ['sync:read', 'sync:write', 'revoke:receive'],
      reviewer: ['sync:read', 'approvals:respond', 'revoke:receive'],
      readonly: ['sync:read', 'revoke:receive'],
    };
    for (const actorRole of cloud.CloudActorRoleSchema.options) {
      expect(cloud.ROLE_MAX_SCOPES[actorRole]).toEqual(allowed[actorRole].filter(scope => scope !== 'host:raw_terminal'));
      expect(cloud.defaultRoleScopesForDevice('desktop_tauri', 'dedicated_personal', actorRole))
        .toEqual(cloud.ROLE_MAX_SCOPES[actorRole]);
      expect(cloud.defaultRoleScopesForDevice('desktop_tauri', 'shared', actorRole))
        .toEqual(['sync:read', 'revoke:receive']);
      for (const scope of cloud.CloudRoleScopeSchema.options) {
        const outcome = cloud.validateDeviceTrustRegistration({ ...registration, actorRole, roleScope: [scope] });
        if (allowed[actorRole].includes(scope)) expect(outcome.ok).toBe(true);
        else expectRejected(outcome, 'ROLE_SCOPE_EXCEEDS_ROLE');
      }
    }
    expectRejected(cloud.validateDeviceTrustRegistration({
      ...registration, ownership: 'shared', roleScope: ['host:raw_terminal'],
    }), 'RAW_TERMINAL_FORBIDDEN_FOR_DEVICE');
  });

  it('rejects signed message alteration and cross-tenant, cross-issuer or cross-device replay', () => {
    const broadcast = signedRevoke({ targetDeviceId: DEVICE });
    const proof = signedProof();
    expect(cloud.evaluateRevokeBroadcast(broadcast, local, issuerOptions).ok).toBe(true);
    expect(cloud.evaluateOfflineReconnectGate(proof, local, reconnectOptions).ok).toBe(true);
    expectRejected(cloud.evaluateRevokeBroadcast({ ...broadcast, targetDeviceId: OTHER_DEVICE }, local, issuerOptions),
      'INVALID_REVOKE_SIGNATURE');
    expectRejected(cloud.evaluateRevokeBroadcast({ ...broadcast, policyEpoch: 9 }, local, issuerOptions),
      'INVALID_REVOKE_SIGNATURE');
    expectRejected(cloud.evaluateOfflineReconnectGate({ ...proof, deviceId: OTHER_DEVICE }, local, reconnectOptions),
      'INVALID_RECONNECT_SIGNATURE');
    expectRejected(cloud.evaluateOfflineReconnectGate({ ...proof, issuerFingerprint: OTHER_ISSUER }, local, reconnectOptions),
      'INVALID_RECONNECT_SIGNATURE');
    expectRejected(cloud.evaluateOfflineReconnectGate({ ...proof, signature: broadcast.signature }, local, reconnectOptions),
      'INVALID_RECONNECT_SIGNATURE');

    const wrongSpaces = [
      [{ tenantId: OTHER_TENANT }, 'TENANT_MISMATCH'],
      [{ issuerFingerprint: OTHER_ISSUER }, 'ISSUER_MISMATCH'],
    ] as const;
    for (const [overrides, code] of wrongSpaces) {
      expectRejected(cloud.evaluateRevokeBroadcast(broadcast, { ...local, ...overrides }, issuerOptions), code);
      expectRejected(cloud.evaluateOfflineReconnectGate(proof, { ...local, ...overrides }, reconnectOptions), code);
    }
    expectRejected(cloud.evaluateOfflineReconnectGate(proof, { ...local, deviceId: OTHER_DEVICE }, reconnectOptions),
      'DEVICE_MISMATCH');
  });
});

describe('P8 encrypted sync envelope boundaries', () => {
  it.each(cloud.ALLOWED_E2EE_ALGORITHMS)('rejects malformed base64url, nonce, key and AAD for %s', algorithm => {
    const valid = envelope(algorithm);
    expect(cloud.validateEncryptedSyncEnvelope(valid)).toEqual({ ok: true, data: valid });
    const base64Options = { minBytes: 1, maxBytes: 1, maxEncodedLen: 2, rejectAllZero: true };
    expect(cloud.decodeStrictBase64Url('YQ', base64Options)).toEqual({ ok: true, data: Buffer.from('a') });
    for (const bad of ['YR', 'YQ=', 'AA', '-', 'Y\n']) {
      expectRejected(cloud.decodeStrictBase64Url(bad, base64Options), 'INVALID_BASE64URL');
    }
    for (const nonce of [valid.nonce + '=', 'A'.repeat(valid.nonce.length), '+' + valid.nonce.slice(1),
      envelope(algorithm === 'AES-256-GCM' ? 'XCHACHA20-POLY1305' : 'AES-256-GCM').nonce]) {
      expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, nonce }), 'INVALID_NONCE');
    }
    for (const ciphertext of [valid.ciphertext + '=', '/' + valid.ciphertext.slice(1), 'A'.repeat(valid.ciphertext.length)]) {
      expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, ciphertext }), 'INVALID_CIPHERTEXT');
    }
    const boundFields = {
      keyId: 'key_airgap_02', tenantId: OTHER_TENANT, issuerFingerprint: OTHER_ISSUER,
      entityType: 'audit_summary', entityId: 'opportunity_fixture_02', entityVersion: 2,
      policyEpoch: 6, idempotencyKey: 'idem-0002',
    };
    for (const [field, value] of Object.entries(boundFields)) {
      expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, [field]: value }), 'AAD_BINDING_MISMATCH');
    }
    expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, aad: valid.aad + '=' }), 'AAD_BINDING_MISMATCH');
    expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, aad: envelope(
      algorithm === 'AES-256-GCM' ? 'XCHACHA20-POLY1305' : 'AES-256-GCM',
    ).aad }), 'AAD_BINDING_MISMATCH');
    expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, algorithm: 'none' }), 'WEAK_OR_UNSUPPORTED_ALGORITHM');
  });

  it('rejects plaintext fields, synthetic credential shapes and every C0/DEL injection in test text without echo', () => {
    const valid = envelope();
    const textFixtures = [
      privateText,
      'sk-' + 'x'.repeat(32),
      'sk-ant-' + 'x'.repeat(40),
      'ghp_' + 'x'.repeat(36),
      'Bearer ' + 'x'.repeat(36),
      ['-----BEGIN ', 'PRIVATE KEY-----\n', 'synthetic placeholder\n', '-----END ', 'PRIVATE KEY-----'].join(''),
      ...[...Array.from({ length: 32 }, (_, n) => n), 127].map(n =>
        `sensitive${String.fromCharCode(n)} ${privateText}`,
      ),
    ];
    for (const text of textFixtures) {
      const ciphertext = Buffer.from(text).toString('base64url');
      expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, ciphertext }), 'PLAINTEXT_IN_CIPHERTEXT', text);
    }
    for (const name of ['bodyText', 'BODY.TEXT', 'message_body', 'api-key', 'raw payload', 'authorization']) {
      expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, [name]: privateText }),
        'FORBIDDEN_PLAINTEXT_FIELD', privateText);
      expectRejected(cloud.scanForbiddenPlaintextKeys({ items: [{ [name]: privateText }] }),
        'FORBIDDEN_PLAINTEXT_FIELD', privateText);
    }
    expectRejected(cloud.validateEncryptedSyncEnvelope({ ...valid, title: privateText }), 'INVALID_INPUT', privateText);
    expectRejected(cloud.scanForbiddenPlaintextKeys({ nested: { deeper: {} } }, 1), 'MAX_NESTING_DEPTH_EXCEEDED');
  });

  it.each(cloud.ALLOWED_E2EE_ALGORITHMS)('rejects same-key nonce reuse without error echo for %s', algorithm => {
    const first = envelope(algorithm);
    const second = {
      ...envelope(algorithm, { entityVersion: 2, idempotencyKey: 'idem-0002' }),
      ciphertext: Buffer.alloc(32, 0xd6).toString('base64url'),
    };
    const otherKey = envelope(algorithm, { keyId: 'key_airgap_02', entityVersion: 2, idempotencyKey: 'idem-0002' });
    expect(second).toMatchObject({ keyId: first.keyId, nonce: first.nonce });
    expect(second.aad).not.toBe(first.aad);
    expect(second.ciphertext).not.toBe(first.ciphertext);

    const statefulValidator = cloud.createNonceTrackingSyncEnvelopeValidator();
    const bridge = new cloud.LocalOfflineCloudBridge();

    expect(statefulValidator(first)).toEqual({ ok: true, data: first });
    expect(bridge.pushSyncEnvelope(first)).toMatchObject({ ok: true, data: first });

    for (const duplicate of [first, second]) {
      for (const result of [statefulValidator(duplicate), bridge.pushSyncEnvelope(duplicate)]) {
        expectRejected(result, 'NONCE_REUSE_DETECTED', duplicate.nonce);
        expectRejected(result, 'NONCE_REUSE_DETECTED', duplicate.ciphertext);
        expectRejected(result, 'NONCE_REUSE_DETECTED', duplicate.aad);
      }
    }

    expect(statefulValidator(otherKey)).toEqual({ ok: true, data: otherKey });
    expect(bridge.pushSyncEnvelope(otherKey)).toMatchObject({ ok: true, data: otherKey });
  });
});

describe('P8 C01 two-dimensional revocation and reconnect', () => {
  it('matches a monotonic oracle across 160 shuffled deliveries and idempotent immediate replay', () => {
    const next = seededRandom(0x54525334);
    let state: cloud.LocalEpochState = { ...local };
    const counts = { apply: 0, policyRollback: 0, controlRollback: 0, otherDevice: 0 };
    for (let wave = 0; wave < 10; wave++) {
      const start = 5 + wave * 8;
      const events = Array.from({ length: 16 }, (_, index) => {
        const policyEpoch = start + (next() % 8);
        const controlEpoch = start + (next() % 8);
        return signedRevoke({
          revokeOperationId: `revop_${(wave * 16 + index).toString(16).padStart(8, '0')}`,
          policyEpoch,
          controlEpoch,
          targetDeviceId: index % 4 === 0 ? OTHER_DEVICE : undefined,
        });
      });
      for (let i = events.length - 1; i > 0; i--) {
        const j = next() % (i + 1);
        [events[i], events[j]] = [events[j]!, events[i]!];
      }
      for (const event of events) {
        const before = Object.freeze({ ...state });
        const decision = cloud.evaluateRevokeBroadcast(event, before, issuerOptions);
        if (event.policyEpoch < before.policyEpoch) {
          counts.policyRollback++;
          expectRejected(decision, 'STALE_POLICY_EPOCH_ROLLBACK');
        } else if (event.controlEpoch < before.controlEpoch) {
          counts.controlRollback++;
          expectRejected(decision, 'STALE_CONTROL_EPOCH_ROLLBACK');
        } else if (event.targetDeviceId === OTHER_DEVICE) {
          counts.otherDevice++;
          expect(decision).toMatchObject({ ok: true, data: { action: 'noop_other_device', clearClientCache: false } });
        } else {
          counts.apply++;
          expect(decision).toMatchObject({
            ok: true,
            data: {
              action: 'revoke_and_clear_screen', clearClientCache: true, appliedRevokeOperationId: event.revokeOperationId,
              nextPolicyEpoch: event.policyEpoch, nextControlEpoch: event.controlEpoch,
            },
          });
          if (!decision.ok) throw new Error('Expected a revocation decision');
          state = {
            ...before,
            policyEpoch: decision.data.nextPolicyEpoch,
            controlEpoch: decision.data.nextControlEpoch,
            lastAppliedRevokeOperationId: decision.data.appliedRevokeOperationId,
          };
          expect(cloud.evaluateRevokeBroadcast(event, state, issuerOptions)).toMatchObject({
            ok: true,
            data: {
              action: 'noop_already_at_epoch', clearClientCache: false,
              nextPolicyEpoch: state.policyEpoch, nextControlEpoch: state.controlEpoch,
            },
          });
        }
        expect(state.policyEpoch).toBeGreaterThanOrEqual(before.policyEpoch);
        expect(state.controlEpoch).toBeGreaterThanOrEqual(before.controlEpoch);
      }
    }
    for (const count of Object.values(counts)) expect(count).toBeGreaterThan(0);
    expect(Object.values(counts).reduce((sum, count) => sum + count, 0)).toBe(160);
  });

  it('invalidates an offline client on the first fresh proof with either epoch advanced', () => {
    for (const [policy, control] of [[6, 5], [5, 6], [6, 7]] as const) {
      const proof = signedProof({ observedPolicyEpoch: policy, observedControlEpoch: control });
      const newer = { ...local, policyEpoch: policy, controlEpoch: control };
      expect(cloud.evaluateOfflineReconnectGate(proof, local, reconnectOptions)).toMatchObject({
        ok: true,
        data: {
          action: 'invalidate_and_resync', clearClientCache: true, nextPolicyEpoch: policy, nextControlEpoch: control,
        },
      });
      expectRejected(cloud.validateCloudAuthSession(session, {
        ...authOptions, minPolicyEpoch: policy, minControlEpoch: control,
      }), 'STALE_SESSION_EPOCH');
      expect(cloud.evaluateOfflineReconnectGate(proof, newer, reconnectOptions)).toMatchObject({
        ok: true, data: { action: 'resume_sync', clearClientCache: false },
      });
      expectRejected(cloud.evaluateOfflineReconnectGate(proof, local, {
        ...reconnectOptions, expectedNonce: 'another_challenge_fixture',
      }), 'RECONNECT_NONCE_MISMATCH');
    }
    for (const [policy, control, code] of [
      [4, 8, 'STALE_POLICY_EPOCH_ROLLBACK'],
      [8, 4, 'STALE_CONTROL_EPOCH_ROLLBACK'],
    ] as const) {
      expectRejected(cloud.evaluateOfflineReconnectGate(
        signedProof({ observedPolicyEpoch: policy, observedControlEpoch: control }), local, reconnectOptions,
      ), code);
    }
    expectRejected(cloud.evaluateOfflineReconnectGate(
      signedProof({ checkedAt: iso(-300_001) }), local, reconnectOptions,
    ), 'STALE_RECONNECT_PROOF');
  });
});

describe('P8 push allowlist and offline bridge', () => {
  it('validates exact push field names and rejects extra names, hidden string keys and plaintext field values', () => {
    expect(cloud.REDACTED_PUSH_ALLOWED_FIELDS).toEqual(exactPushFields);
    const validated = cloud.validateRedactedPushPayload(redactedPush);
    expect(validated).toEqual({ ok: true, data: redactedPush });
    if (!validated.ok) throw new Error('Expected redacted push');
    expect(Object.keys(validated.data).sort()).toEqual([...exactPushFields].sort());
    for (const key of ['body', 'title', 'preview', 'apiKey', 'constructor', '__proto__']) {
      const input = Object.defineProperty({ ...redactedPush }, key, { value: privateText });
      expectRejected(cloud.validateRedactedPushPayload(input), 'PUSH_ALLOWLIST_VIOLATION', privateText);
    }
    const withSymbol = { ...redactedPush, [Symbol('private')]: privateText };
    expect(cloud.validateRedactedPushPayload(withSymbol)).toEqual({ ok: true, data: redactedPush });
    for (const key of exactPushFields) {
      expectRejected(cloud.validateRedactedPushPayload({ ...redactedPush, [key]: privateText }), 'INVALID_INPUT', privateText);
    }
  });

  it('rejects credential-shaped device identifiers in 9-field push payloads without error echo', () => {
    const syntheticCredentials = [
      'ghp_' + 'x'.repeat(36),
      'sk-ant-' + 'x'.repeat(24),
      'AKIA' + 'X'.repeat(16),
    ];
    const bridge = new cloud.LocalOfflineCloudBridge();
    for (const syntheticCredential of syntheticCredentials) {
      const input = { ...redactedPush, targetDeviceId: syntheticCredential };
      expect(cloud.DeviceIdSchema.safeParse(syntheticCredential).success).toBe(true);
      expectRejected(cloud.validateRedactedPushPayload(input), 'PUSH_ALLOWLIST_VIOLATION', syntheticCredential);
      expectRejected(bridge.prepareRedactedPush(input), 'PUSH_ALLOWLIST_VIOLATION', syntheticCredential);
    }
  });

  it('exercises every local bridge slot under a zero-network probe and fails closed without a trust root', () => {
    const probe = installLoopbackProbe(false);
    try {
      const bridge = new cloud.LocalOfflineCloudBridge({ trustedIssuerPublicKey: issuerPublicKey });
      expect(bridge.getStatus()).toEqual({
        mode: 'local_offline', configured: false, networkEnabled: false, protocolVersion: 1,
      });
      for (const result of [
        bridge.registerDeviceTrust(registration),
        bridge.validateSession(session, authOptions),
        bridge.pushSyncEnvelope(envelope()),
        bridge.handleRevokeBroadcast(signedRevoke(), local),
        bridge.verifyOfflineReconnect(signedProof(), local, { expectedNonce: NONCE, nowMs: NOW }),
        bridge.prepareRedactedPush(redactedPush),
      ]) {
        expect(result).toMatchObject({ ok: true, mode: 'local_offline', persistedLocallyOnly: true });
      }
      expect(cloud.createDefaultCloudProtocolBridge(bridge)).toBe(bridge);
      const unconfigured = cloud.createDefaultCloudProtocolBridge();
      expectRejected(unconfigured.handleRevokeBroadcast(signedRevoke(), local), 'UNCONFIGURED_ISSUER_TRUST_ROOT');
      expectRejected(unconfigured.verifyOfflineReconnect(signedProof(), local, {
        expectedNonce: NONCE, nowMs: NOW,
      }), 'UNCONFIGURED_ISSUER_TRUST_ROOT');
    } finally {
      probe.restore();
      expect(probe.observed).toEqual([]);
    }
  });

  it('exercises the public schemas independently of contextual validators', () => {
    expect(cloud.computeIssuerFingerprint('HTTPS://ISSUER.EXAMPLE.TEST///', ' test-deployment ')).toBe(ISSUER);
    expect(() => cloud.computeIssuerFingerprint('https://issuer.example.test', 'bad|deployment')).toThrow();
    expect(cloud.isPlainObject(Object.create(null))).toBe(true);
    expect(cloud.isPlainObject(new Date(NOW))).toBe(false);
    const checks = [
      cloud.DeviceIdSchema.safeParse(DEVICE), cloud.StrictKeyIdSchema.safeParse(KEY_ID),
      cloud.DeviceOwnershipSchema.safeParse(registration.ownership), cloud.IssuerFingerprintSchema.safeParse(ISSUER),
      cloud.DeviceTrustRegistrationSchema.safeParse(registration), cloud.CloudAuthSessionSchema.safeParse(session),
      cloud.E2eeAlgorithmSchema.safeParse(envelope().algorithm), cloud.EncryptedSyncEnvelopeSchema.safeParse(envelope()),
      cloud.LocalEpochStateSchema.safeParse(local), cloud.CloudRevokeBroadcastSchema.safeParse(signedRevoke()),
      cloud.ServerReconnectEpochProofSchema.safeParse(signedProof()), cloud.PushIdSchema.safeParse(redactedPush.pushId),
      cloud.RedactedPushEventTypeSchema.safeParse(redactedPush.eventType),
      cloud.RedactedPushPayloadSchema.safeParse(redactedPush),
      ...cloud.CLOUD_REVOKE_REASON_CODES.map(reason => cloud.CloudRevokeReasonCodeSchema.safeParse(reason)),
    ];
    for (const parsed of checks) expect(parsed.success).toBe(true);
  });
});
