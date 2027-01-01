import { createCipheriv, createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as CloudProtocol from '@/cloud-protocol';
import {
  ALLOWED_E2EE_ALGORITHMS,
  buildCanonicalSyncAad,
  CLOUD_PROTOCOL_VERSION,
  CLOUD_REVOKE_REASON_CODES,
  CloudActorRoleSchema,
  CloudAuthSessionSchema,
  CloudRevokeBroadcastSchema,
  CloudRevokeReasonCodeSchema,
  CloudRoleScopeSchema,
  computeIssuerFingerprint,
  createDefaultCloudProtocolBridge,
  createNonceTrackingSyncEnvelopeValidator,
  decodeStrictBase64Url,
  defaultRoleScopesForDevice,
  DeviceIdSchema,
  DeviceOwnershipSchema,
  DeviceTrustRegistrationSchema,
  E2eeAlgorithmSchema,
  EncryptedSyncEnvelopeSchema,
  evaluateOfflineReconnectGate,
  evaluateRevokeBroadcast,
  isPlainObject,
  IssuerFingerprintSchema,
  LocalEpochStateSchema,
  LocalOfflineCloudBridge,
  PushIdSchema,
  REDACTED_PUSH_ALLOWED_FIELDS,
  RedactedPushEventTypeSchema,
  RedactedPushPayloadSchema,
  ROLE_MAX_SCOPES,
  scanForbiddenPlaintextKeys,
  serializeCloudRevokeBroadcastSigningPayload,
  serializeReconnectEpochProofSigningPayload,
  ServerReconnectEpochProofSchema,
  StrictKeyIdSchema,
  validateCloudAuthSession,
  validateDeviceTrustRegistration,
  validateEncryptedSyncEnvelope,
  validateRedactedPushPayload,
  type CloudAuthSession,
  type CloudProtocolBridge,
  type CloudRevokeBroadcast,
  type DeviceTrustRegistration,
  type EncryptedSyncEnvelope,
  type LocalEpochState,
  type RedactedPushPayload,
  type ServerReconnectEpochProof,
} from '@/cloud-protocol';

const ISSUER_FP = computeIssuerFingerprint('HTTPS://Cloud.OpcOrbit.Com///', ' prod-1 ');
const TENANT_ID = 'tenant_acme_01';
const ACTOR_ID = 'actor_owner_01';
const DEVICE_ID = 'dev_mac_studio_01';
const OTHER_DEVICE_ID = 'dev_iphone_16_02';
const KEY_ID = 'key-0001';

const ISSUER_KEYPAIR = generateKeyPairSync('ed25519');
const WRONG_KEYPAIR = generateKeyPairSync('ed25519');
const DEVICE_KEYPAIR = generateKeyPairSync('ed25519');
const DEVICE_PUB_RAW_32 = DEVICE_KEYPAIR.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
const DEVICE_PUB_B64URL = DEVICE_PUB_RAW_32.toString('base64url');

function isoFromNow(nowMs: number, offsetMs: number): string {
  return new Date(nowMs + offsetMs).toISOString();
}

function makeRegistration(nowMs: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: CLOUD_PROTOCOL_VERSION,
    deviceId: DEVICE_ID,
    tenantId: TENANT_ID,
    actorId: ACTOR_ID,
    actorRole: 'owner',
    issuerFingerprint: ISSUER_FP,
    deviceKind: 'desktop_tauri',
    ownership: 'dedicated_personal',
    roleScope: ['sync:read', 'sync:write', 'approvals:respond', 'revoke:receive'],
    devicePublicKey: DEVICE_PUB_B64URL,
    registeredAt: isoFromNow(nowMs, -60_000),
    ...overrides,
  };
}

function makeSession(nowMs: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: CLOUD_PROTOCOL_VERSION,
    sessionId: 'sess_cloud_0001_valid',
    tenantId: TENANT_ID,
    actorId: ACTOR_ID,
    actorRole: 'owner',
    issuerFingerprint: ISSUER_FP,
    deviceId: DEVICE_ID,
    deviceKind: 'desktop_tauri',
    ownership: 'dedicated_personal',
    roleScope: ['sync:read', 'sync:write', 'revoke:receive'],
    policyEpoch: 5,
    controlEpoch: 5,
    issuedAt: isoFromNow(nowMs, -30_000),
    expiresAt: isoFromNow(nowMs, 3_600_000),
    ...overrides,
  };
}

function makeEncryptedEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const baseMeta = {
    protocolVersion: CLOUD_PROTOCOL_VERSION,
    algorithm: 'AES-256-GCM' as const,
    keyId: KEY_ID,
    tenantId: TENANT_ID,
    issuerFingerprint: ISSUER_FP,
    entityType: 'opportunity_draft',
    entityId: 'opp_2027_001',
    entityVersion: 3,
    policyEpoch: 5,
    idempotencyKey: 'idem-0001',
  };
  const mergedMeta = { ...baseMeta, ...overrides } as Parameters<typeof buildCanonicalSyncAad>[0];
  const aad = typeof overrides.aad === 'string' ? overrides.aad : buildCanonicalSyncAad(mergedMeta);
  const nonceBuf = Buffer.from('a1b2c3d4e5f60718293a4b5c', 'hex');
  const keyBuf = createHash('sha256').update('synthetic-test-dek-seed').digest();
  const cipher = createCipheriv('aes-256-gcm', keyBuf, nonceBuf);
  cipher.setAAD(Buffer.from(aad, 'base64url'));
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from('{"op":"delta","v":3,"seq":42}', 'utf8')),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    ...baseMeta,
    nonce: nonceBuf.toString('base64url'),
    ciphertext: encrypted.toString('base64url'),
    aad,
    ...overrides,
  };
}

function makeSignedRevokeBroadcast(
  nowMs: number,
  overrides: Record<string, unknown> = {},
  signingKey = ISSUER_KEYPAIR.privateKey,
): Record<string, unknown> {
  const unsigned = {
    protocolVersion: CLOUD_PROTOCOL_VERSION,
    revokeOperationId: 'revop_0123456789abcdef',
    issuerFingerprint: ISSUER_FP,
    tenantId: TENANT_ID,
    partitionKey: `${TENANT_ID}:*`,
    policyEpoch: 6,
    controlEpoch: 6,
    reasonCode: 'policy_revoked' as const,
    issuedAt: isoFromNow(nowMs, -1_000),
    requireScreenClear: true as const,
    signatureAlg: 'Ed25519' as const,
    keyId: 'sig-0001',
    ...overrides,
  };
  const payload = serializeCloudRevokeBroadcastSigningPayload(
    unsigned as Omit<CloudRevokeBroadcast, 'signature'>,
  );
  const signature = sign(null, payload, signingKey).toString('base64url');
  return { ...unsigned, signature };
}

function makeSignedReconnectProof(
  nowMs: number,
  overrides: Record<string, unknown> = {},
  signingKey = ISSUER_KEYPAIR.privateKey,
): Record<string, unknown> {
  const unsigned = {
    protocolVersion: CLOUD_PROTOCOL_VERSION,
    receiptId: 'rcpt_epoch_2027_0001_valid',
    issuerFingerprint: ISSUER_FP,
    tenantId: TENANT_ID,
    deviceId: DEVICE_ID,
    nonce: 'nonce_reconnect_0123456789abcdef',
    observedPolicyEpoch: 5,
    observedControlEpoch: 5,
    derivedLocally: false as const,
    serverHttpStatus: 200 as const,
    checkedAt: isoFromNow(nowMs, -5_000),
    signatureAlg: 'Ed25519' as const,
    keyId: 'sig-0001',
    ...overrides,
  };
  const payload = serializeReconnectEpochProofSigningPayload(
    unsigned as Omit<ServerReconnectEpochProof, 'signature'>,
  );
  const signature = sign(null, payload, signingKey).toString('base64url');
  return { ...unsigned, signature };
}

function makeRedactedPush(nowMs: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: CLOUD_PROTOCOL_VERSION,
    pushId: 'push_0123456789abcdef',
    tenantId: TENANT_ID,
    targetDeviceId: DEVICE_ID,
    eventType: 'approval_pending',
    policyEpoch: 5,
    controlEpoch: 5,
    badgeCount: 2,
    sentAt: isoFromNow(nowMs, -2_000),
    ...overrides,
  };
}

function makeLocalState(overrides: Record<string, unknown> = {}): LocalEpochState {
  return {
    issuerFingerprint: ISSUER_FP,
    tenantId: TENANT_ID,
    deviceId: DEVICE_ID,
    policyEpoch: 5,
    controlEpoch: 5,
    ...overrides,
  } as LocalEpochState;
}

describe('EVAL-01 · issuerFingerprint parity with desktop auth_state.rs', () => {
  it('computes exact SHA-256 hex matching Rust to_ascii_lowercase + trailing slash trim', () => {
    const expected = createHash('sha256')
      .update('https://cloud.opcorbit.com|prod-1', 'utf8')
      .digest('hex');
    expect(computeIssuerFingerprint('HTTPS://Cloud.OpcOrbit.Com///', ' prod-1 ')).toBe(expected);
    expect(IssuerFingerprintSchema.safeParse(expected).success).toBe(true);

    // Non-ASCII uppercase stays unchanged (ASCII-only lowercase matching Rust to_ascii_lowercase)
    const nonAsciiExpected = createHash('sha256')
      .update('https://cloud.Ä.example|prod-1', 'utf8')
      .digest('hex');
    expect(computeIssuerFingerprint('HTTPS://Cloud.Ä.Example/', 'prod-1')).toBe(nonAsciiExpected);
  });

  it('rejects empty, slash-only, control-char, delimiter, and malformed fingerprints', () => {
    for (const [origin, dep] of [
      ['///', 'prod-1'],
      ['', 'prod-1'],
      ['   ', 'prod-1'],
      ['https://cloud.opcorbit.com', '   '],
      ['https://cloud.opcorbit.com|evil', 'prod-1'],
      ['https://cloud.opcorbit.com', 'prod|1'],
      ['https://cloud.opcorbit.com\n', 'prod-1'],
      ['https://cloud.opcorbit.com\r1', 'prod-1'],
      ['https://cloud.opcorbit.com\x00', 'prod-1'],
      ['\uFEFFhttps://cloud.opcorbit.com', 'prod-1'],
      ['https://cloud.opcorbit.com', '\uFEFFprod-1'],
      ['\u0085https://cloud.opcorbit.com', 'prod-1'],
      ['https://cloud.opcorbit.com', 'prod-1\u0085'],
    ] as const) {
      expect(() => computeIssuerFingerprint(origin, dep)).toThrow(/INVALID_ISSUER_FINGERPRINT/);
    }

    for (const bad of [
      ` ${ISSUER_FP}`,
      `${ISSUER_FP} `,
      ISSUER_FP.toUpperCase(),
      ISSUER_FP.slice(0, 63),
      `${ISSUER_FP}a`,
      '0'.repeat(64),
    ]) {
      expect(IssuerFingerprintSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('EVAL-02 · DeviceTrustRegistration, ROLE_MAX_SCOPES & CloudAuthSession', () => {
  it('enforces closed least-privilege matrix, blocks unauthorized raw terminal & duplicate scopes', () => {
    const now = Date.now();

    // Mobile / web / shared devices cannot request host:raw_terminal
    for (const [deviceKind, ownership] of [
      ['iphone_safari', 'dedicated_personal'],
      ['mobile_rn', 'dedicated_personal'],
      ['mac_web', 'dedicated_personal'],
      ['desktop_tauri', 'shared'],
    ] as const) {
      const res = validateDeviceTrustRegistration(
        makeRegistration(now, { deviceKind, ownership, actorRole: 'owner', roleScope: ['sync:read', 'host:raw_terminal'] }),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('RAW_TERMINAL_FORBIDDEN_FOR_DEVICE');
    }

    // Non-owners on dedicated desktop_tauri cannot request host:raw_terminal
    for (const actorRole of ['member', 'reviewer', 'readonly'] as const) {
      const res = validateDeviceTrustRegistration(
        makeRegistration(now, { actorRole, roleScope: ['sync:read', 'host:raw_terminal'] }),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('ROLE_SCOPE_EXCEEDS_ROLE');
    }

    // Closed role excess checks
    for (const [actorRole, badScope] of [
      ['readonly', 'approvals:respond'],
      ['readonly', 'sync:write'],
      ['member', 'approvals:respond'],
      ['reviewer', 'sync:write'],
    ] as const) {
      const res = validateDeviceTrustRegistration(
        makeRegistration(now, { actorRole, roleScope: ['sync:read', badScope] }),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('ROLE_SCOPE_EXCEEDS_ROLE');
    }

    // Duplicate roleScope rejected (never silently deduplicated)
    const dupRes = validateDeviceTrustRegistration(
      makeRegistration(now, { roleScope: ['sync:read', 'sync:read'] }),
    );
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) expect(dupRes.code).toBe('DUPLICATE_ROLE_SCOPE');

    // Only dedicated_personal desktop_tauri owner can explicitly opt into host:raw_terminal
    const rawOk = validateDeviceTrustRegistration(
      makeRegistration(now, { roleScope: ['sync:read', 'sync:write', 'host:raw_terminal'] }),
    );
    expect(rawOk.ok).toBe(true);
    if (rawOk.ok) expect(rawOk.data.roleScope).toContain('host:raw_terminal');

    // defaultRoleScopesForDevice NEVER includes host:raw_terminal
    for (const kind of ['mac_web', 'iphone_safari', 'desktop_tauri', 'mobile_rn'] as const) {
      for (const ownership of ['dedicated_personal', 'shared'] as const) {
        for (const role of ['owner', 'member', 'reviewer', 'readonly'] as const) {
          const scopes = defaultRoleScopesForDevice(kind, ownership, role);
          expect(scopes).not.toContain('host:raw_terminal');
          if (ownership === 'shared') expect(scopes).toEqual(['sync:read', 'revoke:receive']);
        }
      }
    }
  });

  it('validates Ed25519 devicePublicKey (rejects all-zero & small-order points) and returns fresh parsed data', () => {
    const now = Date.now();
    const input = makeRegistration(now);
    const valid = validateDeviceTrustRegistration(input);
    expect(valid.ok).toBe(true);
    if (valid.ok) expect(valid.data).not.toBe(input);

    const smallOrderKeys = [
      Buffer.alloc(32, 0).toString('base64url'),
      Buffer.from('0000000000000000000000000000000000000000000000000000000000000080', 'hex').toString('base64url'),
      Buffer.from('0100000000000000000000000000000000000000000000000000000000000000', 'hex').toString('base64url'),
      Buffer.from('0100000000000000000000000000000000000000000000000000000000000080', 'hex').toString('base64url'),
      Buffer.from('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 'hex').toString('base64url'),
      Buffer.from('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex').toString('base64url'),
      Buffer.from('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 'hex').toString('base64url'),
      Buffer.from('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex').toString('base64url'),
      Buffer.from('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 'hex').toString('base64url'),
      Buffer.from('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex').toString('base64url'),
      Buffer.from('c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', 'hex').toString('base64url'),
      Buffer.from('c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa', 'hex').toString('base64url'),
      Buffer.from('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', 'hex').toString('base64url'),
      Buffer.from('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85', 'hex').toString('base64url'),
      Buffer.from('0200000000000000000000000000000000000000000000000000000000000000', 'hex').toString('base64url'),
      Buffer.from('ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex').toString('base64url'),
      'short_key',
    ];
    for (const badKey of smallOrderKeys) {
      const res = validateDeviceTrustRegistration(makeRegistration(now, { devicePublicKey: badKey }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('INVALID_DEVICE_PUBLIC_KEY');
    }

    // 100 freshly generated real Ed25519 public keys must pass 100% of the time
    for (let i = 0; i < 100; i += 1) {
      const kp = generateKeyPairSync('ed25519');
      const raw32 = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
      expect(validateDeviceTrustRegistration(makeRegistration(now, { devicePublicKey: raw32 })).ok).toBe(true);
    }

    // ROLE_MAX_SCOPES is deeply frozen
    expect(Object.isFrozen(ROLE_MAX_SCOPES)).toBe(true);
    expect(Object.isFrozen(ROLE_MAX_SCOPES.owner)).toBe(true);
  });

  it('validates CloudAuthSession time windows, options guards, dual epochs, secrets, and boundRegistration intersection', () => {
    const now = Date.now();
    const regInput = makeRegistration(now, { roleScope: ['sync:read', 'revoke:receive'] });
    const regParsed = validateDeviceTrustRegistration(regInput);
    expect(regParsed.ok).toBe(true);
    if (!regParsed.ok) return;

    // Valid session within boundRegistration subset
    const okInput = makeSession(now, { roleScope: ['sync:read', 'revoke:receive'] });
    const okRes = validateCloudAuthSession(okInput, {
      nowMs: now,
      maxTtlMs: 86_400_000,
      expectedIssuerFingerprint: ISSUER_FP,
      minPolicyEpoch: 5,
      minControlEpoch: 5,
      boundRegistration: regParsed.data,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.data).not.toBe(okInput);

    // Forbidden credential keys
    for (const key of ['bearerToken', 'apiKey', 'access_token']) {
      const res = validateCloudAuthSession(makeSession(now, { [key]: 'sec-0001' }), { nowMs: now });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('FORBIDDEN_PLAINTEXT_FIELD');
        expect(res.message).not.toContain('sec-0001');
      }
    }

    // Time window failures
    expect(validateCloudAuthSession(makeSession(now, { issuedAt: isoFromNow(now, 1000), expiresAt: isoFromNow(now, 1000) }), { nowMs: now })).toMatchObject({ ok: false, code: 'INVALID_SESSION_WINDOW' });
    expect(validateCloudAuthSession(makeSession(now, { expiresAt: isoFromNow(now, 90_000_000) }), { nowMs: now, maxTtlMs: 86_400_000 })).toMatchObject({ ok: false, code: 'SESSION_TTL_EXCEEDED' });
    expect(validateCloudAuthSession(makeSession(now, { issuedAt: isoFromNow(now, -7_200_000), expiresAt: isoFromNow(now, -1_000) }), { nowMs: now })).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });
    expect(validateCloudAuthSession(makeSession(now, { issuedAt: isoFromNow(now, 600_000), expiresAt: isoFromNow(now, 3_600_000) }), { nowMs: now })).toMatchObject({ ok: false, code: 'FUTURE_ISSUED_AT' });

    // Invalid finite option guards (R2 Neon build note)
    for (const badOpts of [{ nowMs: Number.NaN }, { nowMs: 0 }, { nowMs: now, maxTtlMs: 0 }, { nowMs: now, maxTtlMs: -1 }, { nowMs: now, maxTtlMs: Number.POSITIVE_INFINITY }]) {
      expect(validateCloudAuthSession(okInput, badOpts)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    }

    // Stale epochs & issuer mismatch
    expect(validateCloudAuthSession(makeSession(now, { policyEpoch: 4 }), { nowMs: now, minPolicyEpoch: 5 })).toMatchObject({ ok: false, code: 'STALE_SESSION_EPOCH' });
    expect(validateCloudAuthSession(makeSession(now, { controlEpoch: 4 }), { nowMs: now, minControlEpoch: 5 })).toMatchObject({ ok: false, code: 'STALE_SESSION_EPOCH' });
    expect(validateCloudAuthSession(okInput, { nowMs: now, expectedIssuerFingerprint: 'a'.repeat(64) })).toMatchObject({ ok: false, code: 'ISSUER_MISMATCH' });

    // Exceeding boundRegistration scopes or passing invalid boundRegistration
    expect(
      validateCloudAuthSession(makeSession(now, { roleScope: ['sync:read', 'sync:write'] }), {
        nowMs: now,
        boundRegistration: regParsed.data,
      }),
    ).toMatchObject({ ok: false, code: 'SESSION_EXCEEDS_DEVICE_TRUST' });

    const invalidBound = { ...regParsed.data, devicePublicKey: Buffer.alloc(32, 0).toString('base64url') } as DeviceTrustRegistration;
    expect(validateCloudAuthSession(okInput, { nowMs: now, boundRegistration: invalidBound })).toMatchObject({
      ok: false,
      code: 'INVALID_DEVICE_PUBLIC_KEY',
    });

    // Hostile Proxy getter never throws uncaught errors
    const hostile = new Proxy({}, { get() { throw new Error('boom'); }, ownKeys() { return ['protocolVersion']; }, getOwnPropertyDescriptor() { return { enumerable: true, configurable: true }; } });
    expect(validateCloudAuthSession(hostile, { nowMs: now })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    // Unrecognized key with CRLF and >60 chars is sanitized (PR-R1-N-S1-01)
    const evilKey = `evil\r\ninjected_${'x'.repeat(60)}`;
    const unknownKeyRes = validateCloudAuthSession(makeSession(now, { [evilKey]: 'v' }), { nowMs: now });
    expect(unknownKeyRes.ok).toBe(false);
    if (!unknownKeyRes.ok) {
      expect(unknownKeyRes.code).toBe('INVALID_INPUT');
      expect(unknownKeyRes.message).toBe('Unrecognized payload field rejected');
      expect(unknownKeyRes.message).not.toMatch(/[\r\n]/);
      expect(unknownKeyRes.details?.[0]).toBeDefined();
      expect(unknownKeyRes.details?.[0]?.length).toBeLessThanOrEqual(32);
      expect(unknownKeyRes.details?.[0]).toMatch(/^[A-Za-z0-9_.:-]+$/);
    }
  });
});

describe('EVAL-03 · E2EE plaintext defense (incl. R2 0x00/0xFF hardening) & length-prefixed canonical AAD', () => {
  it('blocks forbidden plaintext/secret keys at top level & nested, and enforces max nesting depth', () => {
    for (const [k, v] of [
      ['apiKey', 'key-0000'],
      ['api_key', 'key-0000'],
      ['secret', 'sec-0001'],
      ['bodyText', 'synthetic-plaintext-body'],
      ['prompt', 'synthetic-prompt-value'],
    ] as const) {
      const top = validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ [k]: v }));
      expect(top.ok).toBe(false);
      if (!top.ok) {
        expect(top.code).toBe('FORBIDDEN_PLAINTEXT_FIELD');
        expect(top.message).not.toContain(v);
        expect((top.details ?? []).join(',')).not.toContain(v);
      }

      const nested = validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ extraWrap: [{ inner: { [k]: v } }] }));
      expect(nested).toMatchObject({ ok: false, code: 'FORBIDDEN_PLAINTEXT_FIELD' });
    }

    // Nesting depth > 8 fails closed
    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 9; i += 1) deep = { nest: deep };
    expect(scanForbiddenPlaintextKeys(deep)).toMatchObject({ ok: false, code: 'MAX_NESTING_DEPTH_EXCEEDED' });

    // Cycle guarded safely
    const cyclic: Record<string, unknown> = { safe: 1 };
    cyclic.self = cyclic;
    expect(scanForbiddenPlaintextKeys(cyclic)).toMatchObject({ ok: true, data: true });
  });

  it('rejects JSON, non-JSON UTF-8, Chinese, and R2 0x00/0xFF suffix plaintext in ciphertext', () => {
    const plaintextPayloads: Buffer[] = [
      Buffer.from('{"bodyText":"synthetic-plaintext-body"}', 'utf8'),
      Buffer.from('quarterly-quote-draft-body', 'utf8'),
      Buffer.from('季度客户报价草稿正文内容汇总', 'utf8'),
      Buffer.concat([Buffer.from('quarterly-quote-draft-body', 'utf8'), Buffer.from([0x00])]),
      Buffer.concat([Buffer.from('quarterly-quote-draft-body', 'utf8'), Buffer.from([0xff])]),
      Buffer.concat([Buffer.from('内部报价草稿正文', 'utf8'), Buffer.from([0x00])]),
      Buffer.concat([Buffer.from('内部报价草稿正文', 'utf8'), Buffer.from([0xff])]),
      Buffer.from('\x00\x00\x00\x00\x00\x00{"draft":1}\x00\x00\x00\x00\x00\x00', 'utf8'),
      Buffer.from('\x01\x02\x03\x04\x05\x06api_key\x01\x02\x03\x04\x05\x06', 'utf8'),
      // R1 Grok S1-01 & S1-02: C0/DEL-wrapped JSON and multi-byte C0 padding
      Buffer.concat([Buffer.alloc(6, 0x01), Buffer.from('{"draft":1}', 'utf8'), Buffer.alloc(6, 0x01)]),
      Buffer.concat([Buffer.alloc(6, 0x7f), Buffer.from('{"draft":1}', 'utf8'), Buffer.alloc(6, 0x7f)]),
      Buffer.concat([Buffer.from([0x01]), Buffer.from('{"正文":"报价"}', 'utf8'), Buffer.alloc(4, 0x01)]),
      Buffer.concat([Buffer.from('quarterly-quote-draft-body', 'utf8'), Buffer.alloc(5, 0x01)]),
    ];

    for (const buf of plaintextPayloads) {
      const res = validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ ciphertext: buf.toString('base64url') }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('PLAINTEXT_IN_CIPHERTEXT');
    }

    // 2,000 real AES-256-GCM ciphertexts produce 0 false positives
    const keyBuf = createHash('sha256').update('synthetic-fp-rate-dek').digest();
    const baseEnv = makeEncryptedEnvelope();
    const aadBuf = Buffer.from(baseEnv.aad as string, 'base64url');
    for (let i = 0; i < 2_000; i += 1) {
      const iv = Buffer.alloc(12, 0);
      iv.writeUInt32BE(i + 1, 8);
      const c = createCipheriv('aes-256-gcm', keyBuf, iv);
      c.setAAD(aadBuf);
      const ct = Buffer.concat([c.update(Buffer.from(`{"n":${i}}`, 'utf8')), c.final(), c.getAuthTag()]);
      const res = validateEncryptedSyncEnvelope({ ...baseEnv, nonce: iv.toString('base64url'), ciphertext: ct.toString('base64url') });
      expect(res.ok).toBe(true);
    }
  });

  it('locks exact length-prefixed Canonical AAD vector (R2-G-S1-01) and prevents delimiter collision', () => {
    const meta = {
      protocolVersion: CLOUD_PROTOCOL_VERSION,
      algorithm: 'AES-256-GCM' as const,
      keyId: KEY_ID,
      tenantId: TENANT_ID,
      issuerFingerprint: ISSUER_FP,
      entityType: 'work_item',
      entityId: 'a_b',
      entityVersion: 12,
      policyEpoch: 5,
      idempotencyKey: 'idem_00001111',
    };
    const aad = buildCanonicalSyncAad(meta);
    const decoded = Buffer.from(aad, 'base64url').toString('utf8');
    expect(decoded).toBe(
      [
        '26:opcorbit.cloud.sync.aad.v1',
        '1:1',
        '11:AES-256-GCM',
        `${KEY_ID.length}:${KEY_ID}`,
        `${TENANT_ID.length}:${TENANT_ID}`,
        `64:${ISSUER_FP}`,
        '9:work_item',
        '3:a_b',
        '2:12',
        '1:5',
        '13:idem_00001111',
      ].join('\n'),
    );

    const aad2 = buildCanonicalSyncAad({ ...meta, entityType: 'work_item_a', entityId: 'b' });
    expect(aad2).not.toBe(aad);

    // Pipe injection rejected in strict identifiers
    for (const badOverride of [
      { entityId: 'opp|injected' },
      { keyId: 'key|0001' },
      { idempotencyKey: 'idem|0001' },
    ]) {
      expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope(badOverride)).ok).toBe(false);
    }

    // Tampered AAD rejected
    const tamperedAad = Buffer.from(`${decoded}\ntampered`, 'utf8').toString('base64url');
    expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ aad: tamperedAad }))).toMatchObject({
      ok: false,
      code: 'AAD_BINDING_MISMATCH',
    });
  });
});

describe('EVAL-04 · Strong AEAD algorithms, canonical base64url, and real AES-256-GCM / XChaCha20-Poly1305', () => {
  it('rejects weak/plaintext algorithms, invalid nonces, short/zero ciphertext, and non-canonical base64url', () => {
    for (const badAlg of ['none', 'plain', 'plaintext', 'AES-256-CBC', 'RC4']) {
      expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ algorithm: badAlg }))).toMatchObject({
        ok: false,
        code: 'WEAK_OR_UNSUPPORTED_ALGORITHM',
      });
    }

    // Nonce failures: wrong size / all-zero / malleable trailing bits
    expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ nonce: Buffer.alloc(12, 0).toString('base64url') }))).toMatchObject({ ok: false, code: 'INVALID_NONCE' });
    expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ nonce: randomBytes(16).toString('base64url') }))).toMatchObject({ ok: false, code: 'INVALID_NONCE' });
    expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ algorithm: 'XCHACHA20-POLY1305', nonce: randomBytes(12).toString('base64url') }))).toMatchObject({ ok: false, code: 'INVALID_NONCE' });

    // Ciphertext failures: < 17B / all-zero / padded '=' / '+'
    expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ ciphertext: randomBytes(16).toString('base64url') }))).toMatchObject({ ok: false, code: 'INVALID_CIPHERTEXT' });
    expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ ciphertext: Buffer.alloc(32, 0).toString('base64url') }))).toMatchObject({ ok: false, code: 'INVALID_CIPHERTEXT' });
    expect(validateEncryptedSyncEnvelope(makeEncryptedEnvelope({ ciphertext: `${randomBytes(17).toString('base64url')}=` }))).toMatchObject({ ok: false, code: 'INVALID_CIPHERTEXT' });

    // Non-canonical trailing-bit malleable base64url ('YR' decodes to 'a' which re-encodes as 'YQ')
    expect(decodeStrictBase64Url('YR', { minBytes: 1, maxBytes: 4, maxEncodedLen: 8 })).toMatchObject({ ok: false, code: 'INVALID_BASE64URL' });
    expect(decodeStrictBase64Url('YQ==', { minBytes: 1, maxBytes: 4, maxEncodedLen: 8 })).toMatchObject({ ok: false, code: 'INVALID_BASE64URL' });
    expect(decodeStrictBase64Url('YQ', { minBytes: 1, maxBytes: 4, maxEncodedLen: 8 }).ok).toBe(true);
  });

  it('accepts real AES-256-GCM and XCHACHA20-POLY1305 envelopes and returns fresh parsed objects', () => {
    const gcmInput = makeEncryptedEnvelope();
    const gcmRes = validateEncryptedSyncEnvelope(gcmInput);
    expect(gcmRes.ok).toBe(true);
    if (gcmRes.ok) expect(gcmRes.data).not.toBe(gcmInput);

    const xchachaNonce = Buffer.from('0102030405060708090a0b0c0d0e0f101112131415161718', 'hex').toString('base64url');
    const xchachaCiphertext = createHash('sha512').update('synthetic-xchacha-binary-block').digest().toString('base64url');
    const xchachaRes = validateEncryptedSyncEnvelope(
      makeEncryptedEnvelope({
        algorithm: 'XCHACHA20-POLY1305',
        nonce: xchachaNonce,
        ciphertext: xchachaCiphertext,
      }),
    );
    expect(xchachaRes.ok).toBe(true);
  });

  it.each(ALLOWED_E2EE_ALGORITHMS)('rejects %s nonce reuse per key in the offline bridge', (algorithm) => {
    const bridge = new LocalOfflineCloudBridge();
    const nonce = Buffer.alloc(algorithm === 'AES-256-GCM' ? 12 : 24, 1).toString('base64url');
    const ciphertext = Buffer.alloc(32, 0xff).toString('base64url');
    const changedCiphertext = Buffer.alloc(32, 0xfe).toString('base64url');
    const first = makeEncryptedEnvelope({ algorithm, nonce, ciphertext });
    const changed = { algorithm, nonce, ciphertext: changedCiphertext, entityVersion: 4, idempotencyKey: 'idem-0002' };
    const second = makeEncryptedEnvelope(changed);
    expect(second.aad).not.toBe(first.aad);
    expect(validateEncryptedSyncEnvelope(second).ok).toBe(true);
    expect(bridge.pushSyncEnvelope({ ...first, aad: 'AAAA' })).toMatchObject({ ok: false, code: 'AAD_BINDING_MISMATCH' });
    expect(bridge.pushSyncEnvelope(first)).toMatchObject({ ok: true });

    for (const replay of [first, second]) {
      const result = bridge.pushSyncEnvelope(replay);
      expect(result).toMatchObject({ ok: false, code: 'NONCE_REUSE_DETECTED' });
      expect(JSON.stringify(result)).not.toContain(nonce);
      expect(JSON.stringify(result)).not.toContain(String(replay.ciphertext));
    }

    expect(bridge.pushSyncEnvelope(makeEncryptedEnvelope({ ...changed, keyId: 'key-0002' }))).toMatchObject({ ok: true });
    const freshNonce = Buffer.alloc(algorithm === 'AES-256-GCM' ? 12 : 24, 2).toString('base64url');
    expect(bridge.pushSyncEnvelope(makeEncryptedEnvelope({ ...changed, nonce: freshNonce }))).toMatchObject({ ok: true });
  });

  it('rejects new nonce pairs at capacity and retains replay detection', () => {
    const validate = createNonceTrackingSyncEnvelopeValidator(1);
    const first = makeEncryptedEnvelope();
    const next = makeEncryptedEnvelope({ keyId: 'key-0002' });
    expect(validate(first)).toMatchObject({ ok: true });
    expect(validate(next)).toMatchObject({ ok: false, code: 'NONCE_TRACKING_CAPACITY_EXCEEDED' });
    expect(validate(first)).toMatchObject({ ok: false, code: 'NONCE_REUSE_DETECTED' });
  });
});

describe('EVAL-05 · C01 Revoke Broadcast (offline Ed25519 + 2D lattice + targetDeviceId) & ServerReconnectEpochProof', () => {
  it('verifies Ed25519 signatures offline, locks 6 reason codes, validates localState, and evaluates full 2D epoch lattice', () => {
    const now = Date.now();
    const local = makeLocalState({ policyEpoch: 5, controlEpoch: 5 });

    // Forged signature, tampered field, wrong key
    const validBroadcast = makeSignedRevokeBroadcast(now, { policyEpoch: 6, controlEpoch: 6 });
    expect(evaluateRevokeBroadcast({ ...validBroadcast, signature: Buffer.alloc(64, 7).toString('base64url') }, local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({ ok: false, code: 'INVALID_REVOKE_SIGNATURE' });
    expect(evaluateRevokeBroadcast({ ...validBroadcast, policyEpoch: 7 }, local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({ ok: false, code: 'INVALID_REVOKE_SIGNATURE' });
    expect(evaluateRevokeBroadcast(validBroadcast, local, { issuerPublicKey: WRONG_KEYPAIR.publicKey })).toMatchObject({ ok: false, code: 'INVALID_REVOKE_SIGNATURE' });

    // All 6 exact reason codes pass; ControlRevocationReasonSchema value rejected
    for (const reasonCode of CLOUD_REVOKE_REASON_CODES) {
      const res = evaluateRevokeBroadcast(makeSignedRevokeBroadcast(now, { reasonCode, policyEpoch: 6, controlEpoch: 6 }), local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey });
      expect(res.ok).toBe(true);
    }
    expect(evaluateRevokeBroadcast(makeSignedRevokeBroadcast(now, { reasonCode: 'device_unbound_or_lost' }), local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey }).ok).toBe(false);

    // Cross-tenant partitionKey & invalid localState
    expect(evaluateRevokeBroadcast(makeSignedRevokeBroadcast(now, { partitionKey: 't000:*' }), local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({ ok: false, code: 'INVALID_PARTITION_KEY' });
    expect(evaluateRevokeBroadcast(validBroadcast, { ...local, policyEpoch: Number.NaN }, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({ ok: false, code: 'INVALID_LOCAL_STATE' });
    expect(evaluateRevokeBroadcast(validBroadcast, new Map(), { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({ ok: false, code: 'INVALID_LOCAL_STATE' });

    // Full 2D lattice against local=(5,5)
    expect(evaluateRevokeBroadcast(makeSignedRevokeBroadcast(now, { policyEpoch: 4, controlEpoch: 6 }), local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({ ok: false, code: 'STALE_POLICY_EPOCH_ROLLBACK' });
    expect(evaluateRevokeBroadcast(makeSignedRevokeBroadcast(now, { policyEpoch: 6, controlEpoch: 4 }), local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({ ok: false, code: 'STALE_CONTROL_EPOCH_ROLLBACK' });

    // True idempotent redelivery at equal epoch requires matching lastAppliedRevokeOperationId (Bugbot #5111593874)
    const equalRevoke = makeSignedRevokeBroadcast(now, { revokeOperationId: 'revop_aaaa0000bbbb1111', policyEpoch: 5, controlEpoch: 5 });
    expect(
      evaluateRevokeBroadcast(equalRevoke, { ...local, lastAppliedRevokeOperationId: 'revop_aaaa0000bbbb1111' }, { issuerPublicKey: ISSUER_KEYPAIR.publicKey }),
    ).toMatchObject({
      ok: true,
      data: { action: 'noop_already_at_epoch', clearClientCache: false, nextPolicyEpoch: 5, nextControlEpoch: 5 },
    });
    // Equal epoch WITHOUT matching lastAppliedRevokeOperationId fails closed -> revoke_and_clear_screen
    expect(evaluateRevokeBroadcast(equalRevoke, local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({
      ok: true,
      data: { action: 'revoke_and_clear_screen', clearClientCache: true, nextPolicyEpoch: 5, nextControlEpoch: 5, appliedRevokeOperationId: 'revop_aaaa0000bbbb1111' },
    });

    // Bugbot #5111593874 scenario (a): noop_other_device advances watermark to (6,6), then signed local revoke at (6,6) must STILL revoke
    const otherStep = evaluateRevokeBroadcast(
      makeSignedRevokeBroadcast(now, { revokeOperationId: 'revop_1111000022223333', targetDeviceId: OTHER_DEVICE_ID, policyEpoch: 6, controlEpoch: 6 }),
      local,
      { issuerPublicKey: ISSUER_KEYPAIR.publicKey },
    );
    expect(otherStep).toMatchObject({ ok: true, data: { action: 'noop_other_device', clearClientCache: false, nextPolicyEpoch: 6, nextControlEpoch: 6 } });
    const afterOtherLocal = { ...local, policyEpoch: 6, controlEpoch: 6 };
    const localAtSix = makeSignedRevokeBroadcast(now, { revokeOperationId: 'revop_4444000055556666', policyEpoch: 6, controlEpoch: 6 });
    expect(evaluateRevokeBroadcast(localAtSix, afterOtherLocal, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({
      ok: true,
      data: { action: 'revoke_and_clear_screen', clearClientCache: true, nextPolicyEpoch: 6, nextControlEpoch: 6, appliedRevokeOperationId: 'revop_4444000055556666' },
    });
    // Redelivery after recording lastAppliedRevokeOperationId -> noop_already_at_epoch
    expect(
      evaluateRevokeBroadcast(localAtSix, { ...afterOtherLocal, lastAppliedRevokeOperationId: 'revop_4444000055556666' }, { issuerPublicKey: ISSUER_KEYPAIR.publicKey }),
    ).toMatchObject({
      ok: true,
      data: { action: 'noop_already_at_epoch', clearClientCache: false, nextPolicyEpoch: 6, nextControlEpoch: 6 },
    });

    // Bugbot #5111593874 scenario (b): reconnect invalidate_and_resync advances watermark to (6,6), then signed local revoke at (6,6) must STILL revoke
    const reconnectAdvance = evaluateOfflineReconnectGate(
      makeSignedReconnectProof(now, { observedPolicyEpoch: 6, observedControlEpoch: 6 }),
      local,
      { issuerPublicKey: ISSUER_KEYPAIR.publicKey, expectedNonce: 'nonce_reconnect_0123456789abcdef', nowMs: now },
    );
    expect(reconnectAdvance).toMatchObject({ ok: true, data: { action: 'invalidate_and_resync', clearClientCache: true, nextPolicyEpoch: 6, nextControlEpoch: 6 } });
    expect(evaluateRevokeBroadcast(localAtSix, { ...local, policyEpoch: 6, controlEpoch: 6 }, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({
      ok: true,
      data: { action: 'revoke_and_clear_screen', clearClientCache: true, nextPolicyEpoch: 6, nextControlEpoch: 6, appliedRevokeOperationId: 'revop_4444000055556666' },
    });

    // Valid 44B Ed25519 SPKI DER Buffer & public PEM string accepted; small-order/off-curve/private keys rejected (PR-R1-N-S0-01)
    const validSpkiDer = ISSUER_KEYPAIR.publicKey.export({ format: 'der', type: 'spki' });
    const validPem = ISSUER_KEYPAIR.publicKey.export({ format: 'pem', type: 'spki' }) as string;
    const privatePem = ISSUER_KEYPAIR.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
    const privateDer = ISSUER_KEYPAIR.privateKey.export({ format: 'der', type: 'pkcs8' });
    expect(validSpkiDer.length).toBe(44);
    expect(evaluateRevokeBroadcast(validBroadcast, local, { issuerPublicKey: validSpkiDer }).ok).toBe(true);
    expect(evaluateRevokeBroadcast(validBroadcast, local, { issuerPublicKey: validPem }).ok).toBe(true);

    const badIssuerKeys = [
      Buffer.from('0000000000000000000000000000000000000000000000000000000000000000', 'hex'),
      Buffer.from('0100000000000000000000000000000000000000000000000000000000000080', 'hex'),
      Buffer.from('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex'),
      Buffer.from('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex'),
      Buffer.from('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex'),
      Buffer.from('0200000000000000000000000000000000000000000000000000000000000000', 'hex'),
      Buffer.from('ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex'),
      privatePem,
      Buffer.from(privatePem, 'utf8'),
      privateDer,
      ISSUER_KEYPAIR.privateKey,
    ];
    for (const badKey of badIssuerKeys) {
      expect(evaluateRevokeBroadcast(validBroadcast, local, { issuerPublicKey: badKey })).toMatchObject({ ok: false, code: 'INVALID_REVOKE_SIGNATURE' });
    }

    // Unrecognized key with CRLF in localState is sanitized (PR-R1-N-S1-01)
    const evilLocalKey = `bad\r\nlocal_${'y'.repeat(60)}`;
    const badLocalRes = evaluateRevokeBroadcast(validBroadcast, { ...local, [evilLocalKey]: 1 }, { issuerPublicKey: ISSUER_KEYPAIR.publicKey });
    expect(badLocalRes.ok).toBe(false);
    if (!badLocalRes.ok) {
      expect(badLocalRes.code).toBe('INVALID_LOCAL_STATE');
      expect(badLocalRes.message).toBe('Unrecognized payload field rejected');
      expect(badLocalRes.message).not.toMatch(/[\r\n]/);
      expect(badLocalRes.details?.[0]?.length).toBeLessThanOrEqual(32);
    }

    // encodeSigning rejects newline injection (PR-R1-N-S2-02)
    expect(() =>
      serializeCloudRevokeBroadcastSigningPayload({
        ...(validBroadcast as Omit<CloudRevokeBroadcast, 'signature'>),
        keyId: 'key\n0001',
      }),
    ).toThrow(/INVALID_SIGNING_FIELD/);

    for (const [p, c] of [[6, 5], [5, 6], [6, 6]] as const) {
      expect(evaluateRevokeBroadcast(makeSignedRevokeBroadcast(now, { policyEpoch: p, controlEpoch: c }), local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({
        ok: true,
        data: { action: 'revoke_and_clear_screen', clearClientCache: true, nextPolicyEpoch: p, nextControlEpoch: c },
      });
    }

    // targetDeviceId: targeted to this device vs another device
    expect(evaluateRevokeBroadcast(makeSignedRevokeBroadcast(now, { targetDeviceId: DEVICE_ID, policyEpoch: 6, controlEpoch: 6 }), local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({
      ok: true,
      data: { action: 'revoke_and_clear_screen', clearClientCache: true, nextPolicyEpoch: 6, nextControlEpoch: 6 },
    });
    expect(evaluateRevokeBroadcast(makeSignedRevokeBroadcast(now, { targetDeviceId: OTHER_DEVICE_ID, policyEpoch: 6, controlEpoch: 6 }), local, { issuerPublicKey: ISSUER_KEYPAIR.publicKey })).toMatchObject({
      ok: true,
      data: { action: 'noop_other_device', clearClientCache: false, nextPolicyEpoch: 6, nextControlEpoch: 6 },
    });
  });

  it('enforces signed ServerReconnectEpochProof with nonce, freshness, finite guards, and 2D lattice', () => {
    const now = Date.now();
    const local = makeLocalState({ policyEpoch: 5, controlEpoch: 5 });
    const expectedNonce = 'nonce_reconnect_0123456789abcdef';
    const baseOpts = { issuerPublicKey: ISSUER_KEYPAIR.publicKey, expectedNonce, nowMs: now, maxProofAgeMs: 300_000 };

    // Reject derivedLocally: true, non-200 status, forged/wrong-key signature, wrong nonce, stale/future checkedAt, invalid finite options
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { derivedLocally: true }), local, baseOpts).ok).toBe(false);
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { serverHttpStatus: 500 }), local, baseOpts).ok).toBe(false);
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, {}, WRONG_KEYPAIR.privateKey), local, baseOpts)).toMatchObject({ ok: false, code: 'INVALID_RECONNECT_SIGNATURE' });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { nonce: 'nonce_different_0123456789abcdef' }), local, baseOpts)).toMatchObject({ ok: false, code: 'RECONNECT_NONCE_MISMATCH' });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { checkedAt: isoFromNow(now, -600_000) }), local, baseOpts)).toMatchObject({ ok: false, code: 'STALE_RECONNECT_PROOF' });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { checkedAt: isoFromNow(now, 600_000) }), local, baseOpts)).toMatchObject({ ok: false, code: 'STALE_RECONNECT_PROOF' });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now), local, { ...baseOpts, maxProofAgeMs: Number.NaN })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now), local, { ...baseOpts, maxProofAgeMs: 0 })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { deviceId: OTHER_DEVICE_ID }), local, baseOpts)).toMatchObject({ ok: false, code: 'DEVICE_MISMATCH' });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { observedPolicyEpoch: 4, observedControlEpoch: 6 }), local, baseOpts)).toMatchObject({ ok: false, code: 'STALE_POLICY_EPOCH_ROLLBACK' });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { observedPolicyEpoch: 6, observedControlEpoch: 4 }), local, baseOpts)).toMatchObject({ ok: false, code: 'STALE_CONTROL_EPOCH_ROLLBACK' });

    // Equal -> resume_sync; advanced -> invalidate_and_resync + clearClientCache: true
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { observedPolicyEpoch: 5, observedControlEpoch: 5 }), local, baseOpts)).toMatchObject({
      ok: true,
      data: { action: 'resume_sync', clearClientCache: false, nextPolicyEpoch: 5, nextControlEpoch: 5 },
    });
    expect(evaluateOfflineReconnectGate(makeSignedReconnectProof(now, { observedPolicyEpoch: 6, observedControlEpoch: 5 }), local, baseOpts)).toMatchObject({
      ok: true,
      data: { action: 'invalidate_and_resync', clearClientCache: true, nextPolicyEpoch: 6, nextControlEpoch: 5 },
    });

    // Reconnect gate accepts valid 44B Ed25519 SPKI DER Buffer and rejects small-order/off-curve/private keys
    const validProof = makeSignedReconnectProof(now, { observedPolicyEpoch: 5, observedControlEpoch: 5 });
    const spkiDer = ISSUER_KEYPAIR.publicKey.export({ format: 'der', type: 'spki' });
    expect(evaluateOfflineReconnectGate(validProof, local, { ...baseOpts, issuerPublicKey: spkiDer }).ok).toBe(true);
    const privPem = ISSUER_KEYPAIR.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
    for (const badKey of [
      Buffer.from('0100000000000000000000000000000000000000000000000000000000000080', 'hex'),
      Buffer.from('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex'),
      Buffer.from('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex'),
      Buffer.from('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex'),
      Buffer.from('0000000000000000000000000000000000000000000000000000000000000000', 'hex'),
      Buffer.from('0200000000000000000000000000000000000000000000000000000000000000', 'hex'),
      Buffer.from('ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex'),
      privPem,
      ISSUER_KEYPAIR.privateKey,
    ]) {
      expect(evaluateOfflineReconnectGate(validProof, local, { ...baseOpts, issuerPublicKey: badKey })).toMatchObject({ ok: false, code: 'INVALID_RECONNECT_SIGNATURE' });
    }
  });
});

describe('EVAL-06 · RedactedPushPayload 9-field strict allowlist & zero free-text injection', () => {
  it('accepts exact 9-field payloads and blocks extra keys, free-text fields, and invalid badge counts', () => {
    const now = Date.now();
    const validInput = makeRedactedPush(now);
    const ok = validateRedactedPushPayload(validInput);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.data).not.toBe(validInput);
    expect(REDACTED_PUSH_ALLOWED_FIELDS).toHaveLength(9);

    for (const [extraKey, secretVal] of [
      ['title', 'Confidential Client Quote'],
      ['body', 'synthetic-plaintext-body'],
      ['bodyText', 'synthetic-plaintext-body'],
      ['preview', 'secret-preview-snippet'],
      ['apiKey', 'key-0000'],
    ] as const) {
      const res = validateRedactedPushPayload(makeRedactedPush(now, { [extraKey]: secretVal }));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('PUSH_ALLOWLIST_VIOLATION');
        expect(res.message).not.toContain(secretVal);
        expect((res.details ?? []).join(',')).not.toContain(secretVal);
        expect(res.details).toContain(extraKey);
      }
    }

    // Free-text injection in pushId / targetDeviceId & bad badgeCount
    expect(validateRedactedPushPayload(makeRedactedPush(now, { pushId: 'push_客户报价正文' })).ok).toBe(false);
    expect(validateRedactedPushPayload(makeRedactedPush(now, { targetDeviceId: 'device with spaces' })).ok).toBe(false);
    expect(validateRedactedPushPayload(makeRedactedPush(now, { badgeCount: 1.5 })).ok).toBe(false);
    expect(validateRedactedPushPayload(makeRedactedPush(now, { badgeCount: -1 })).ok).toBe(false);
    expect(validateRedactedPushPayload(makeRedactedPush(now, { badgeCount: 10000 })).ok).toBe(false);
  });

  it('rejects credential-shaped push strings and control characters without echoing them', () => {
    const now = Date.now();
    const bridge = new LocalOfflineCloudBridge();
    const credentials = [
      ['ghp', 'ab12'.repeat(9)].join('_'),
      ['github', 'pat', 'ab12'.repeat(9)].join('_'),
      ['sk', 'ab12'.repeat(8)].join('-'),
      ['sk', 'ant', 'ab12'.repeat(8)].join('-'),
      ['Bearer', 'ab12'.repeat(8)].join(' '),
      ['AKIA', 'AB12'.repeat(4)].join(''),
      ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '),
    ];
    const controlCharacters = [0, 9, 10, 13, 31, 127].map((code) => `device-abc123${String.fromCharCode(code)}`);
    for (const field of ['pushId', 'tenantId', 'targetDeviceId', 'eventType', 'sentAt']) {
      for (const value of [...credentials, ...controlCharacters]) {
        const input = makeRedactedPush(now, { [field]: value });
        expect(RedactedPushPayloadSchema.safeParse(input).success).toBe(false);
        for (const result of [validateRedactedPushPayload(input), bridge.prepareRedactedPush(input)]) {
          expect(result).toMatchObject({ ok: false, code: 'PUSH_ALLOWLIST_VIOLATION' });
          expect(JSON.stringify(result)).not.toContain(JSON.stringify(value).slice(1, -1));
        }
      }
    }
    for (const field of ['spaceId', 'approvalId']) {
      expect(bridge.prepareRedactedPush(makeRedactedPush(now, { [field]: credentials[0] })))
        .toMatchObject({ ok: false, code: 'PUSH_ALLOWLIST_VIOLATION' });
    }
    for (const targetDeviceId of [DEVICE_ID, 'ios-commute-02', 'device-abc123']) {
      const input = makeRedactedPush(now, { targetDeviceId });
      expect(validateRedactedPushPayload(input)).toMatchObject({ ok: true, data: input });
      expect(bridge.prepareRedactedPush(input)).toMatchObject({ ok: true, data: input });
    }
  });

  it('blocks alphanumeric-prefixed and control-split credentials while keeping legitimate kebab/underscore IDs', () => {
    const now = Date.now();
    const bridge = new LocalOfflineCloudBridge();
    const body16 = 'ab12'.repeat(4);
    const body32 = 'ab12'.repeat(8);
    const body36 = 'ab12'.repeat(9);
    const upper16 = 'AB12'.repeat(4);

    const prefixedTargetCredentials = [
      ['xghp', body36].join('_'),
      ['xgithub', 'pat', body36].join('_'),
      ['xsk', body32].join('-'),
      ['xsk', 'ant', body32].join('-'),
      ['xAKIA', upper16].join(''),
      ['xASIA', upper16].join(''),
      ['xakia', body16].join(''),
    ];
    for (const value of prefixedTargetCredentials) {
      const input = makeRedactedPush(now, { targetDeviceId: value });
      expect(RedactedPushPayloadSchema.safeParse(input).success).toBe(false);
      for (const result of [validateRedactedPushPayload(input), bridge.prepareRedactedPush(input)]) {
        expect(result).toMatchObject({ ok: false, code: 'PUSH_ALLOWLIST_VIOLATION' });
        expect(JSON.stringify(result)).not.toContain(value);
      }
    }

    const prefixedTenantCredentials = [
      ['xghp', body36].join('_'),
      ['xgithub', 'pat', body36].join('_'),
      ['xsk', body32].join('-'),
      ['xsk', 'ant', body32].join('-'),
      ['xakia', body16].join(''),
    ];
    for (const value of prefixedTenantCredentials) {
      const input = makeRedactedPush(now, { tenantId: value });
      expect(RedactedPushPayloadSchema.safeParse(input).success).toBe(false);
      for (const result of [validateRedactedPushPayload(input), bridge.prepareRedactedPush(input)]) {
        expect(result).toMatchObject({ ok: false, code: 'PUSH_ALLOWLIST_VIOLATION' });
        expect(JSON.stringify(result)).not.toContain(value);
      }
    }

    const credentialExtraKeys = [
      ['ghp', body36].join('_'),
      ['sk', body32].join('-'),
      ['AKIA', upper16].join(''),
      ['xghp', body36].join('_'),
      ['xsk', body32].join('-'),
      ['xAKIA', upper16].join(''),
      ['xASIA', upper16].join(''),
      ['ghp', `ab12${String.fromCharCode(0)}${'ab12'.repeat(4)}`].join('_'),
      ['xsk', `${String.fromCharCode(7)}${body16}`].join('-'),
      ['AKIA', `${String.fromCharCode(31)}${upper16}`].join(''),
    ];
    for (const extraKey of credentialExtraKeys) {
      const input = makeRedactedPush(now, { [extraKey]: 'v' });
      const strippedBody = extraKey.replace(/[\u0000-\u001f\u007f]/g, '');
      for (const result of [validateRedactedPushPayload(input), bridge.prepareRedactedPush(input)]) {
        expect(result).toMatchObject({ ok: false, code: 'PUSH_ALLOWLIST_VIOLATION', details: ['_'] });
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain(JSON.stringify(extraKey).slice(1, -1));
        expect(serialized).not.toContain(strippedBody);
        expect(serialized).not.toContain(body16);
        expect(serialized).not.toContain(upper16);
      }
    }

    for (const targetDeviceId of [
      DEVICE_ID,
      'ios-commute-02',
      'device-abc123',
      'task-worker-device-01',
      'desk-mac-studio-2027-01',
      'kiosk-lobby-terminal-01',
    ]) {
      const input = makeRedactedPush(now, { targetDeviceId });
      expect(RedactedPushPayloadSchema.safeParse(input).success).toBe(true);
      expect(validateRedactedPushPayload(input)).toMatchObject({ ok: true, data: input });
      expect(bridge.prepareRedactedPush(input)).toMatchObject({ ok: true, data: input });
    }

    const asiaTenantInput = makeRedactedPush(now, { tenantId: 'tenant_asia2027production01' });
    expect(RedactedPushPayloadSchema.safeParse(asiaTenantInput).success).toBe(true);
    expect(validateRedactedPushPayload(asiaTenantInput)).toMatchObject({ ok: true, data: asiaTenantInput });
    expect(bridge.prepareRedactedPush(asiaTenantInput)).toMatchObject({ ok: true, data: asiaTenantInput });
  });
});

describe('EVAL-07 · LocalOfflineCloudBridge zero-network, fail-closed trust root & static scan', () => {
  it('operates 100% offline with 0 fetch calls and fails closed without configured issuer trust root', () => {
    const now = Date.now();
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = ((() => {
      fetchCalls += 1;
      throw new Error('Network call forbidden in local_offline mode');
    }) as unknown) as typeof fetch;

    try {
      const defaultBridge = createDefaultCloudProtocolBridge();
      expect(defaultBridge.getStatus()).toEqual({
        mode: 'local_offline',
        configured: false,
        networkEnabled: false,
        protocolVersion: CLOUD_PROTOCOL_VERSION,
      });

      const local = makeLocalState();
      const revokeMsg = makeSignedRevokeBroadcast(now, { policyEpoch: 6, controlEpoch: 6 });
      const proofMsg = makeSignedReconnectProof(now, { observedPolicyEpoch: 6, observedControlEpoch: 6 });

      // Fail-closed without trustedIssuerPublicKey
      expect(defaultBridge.handleRevokeBroadcast(revokeMsg, local)).toMatchObject({
        ok: false,
        mode: 'local_offline',
        code: 'UNCONFIGURED_ISSUER_TRUST_ROOT',
      });
      expect(
        defaultBridge.verifyOfflineReconnect(proofMsg, local, {
          expectedNonce: 'nonce_reconnect_0123456789abcdef',
          nowMs: now,
        }),
      ).toMatchObject({
        ok: false,
        mode: 'local_offline',
        code: 'UNCONFIGURED_ISSUER_TRUST_ROOT',
      });

      // With trustedIssuerPublicKey configured, all 7 slots verify locally offline with 0 network calls
      const trustedBridge = new LocalOfflineCloudBridge({ trustedIssuerPublicKey: ISSUER_KEYPAIR.publicKey });
      expect(trustedBridge.registerDeviceTrust(makeRegistration(now))).toMatchObject({ ok: true, mode: 'local_offline', persistedLocallyOnly: true });
      expect(trustedBridge.validateSession(makeSession(now), { nowMs: now })).toMatchObject({ ok: true, mode: 'local_offline', persistedLocallyOnly: true });
      expect(trustedBridge.pushSyncEnvelope(makeEncryptedEnvelope())).toMatchObject({ ok: true, mode: 'local_offline', persistedLocallyOnly: true });
      expect(trustedBridge.handleRevokeBroadcast(revokeMsg, local)).toMatchObject({ ok: true, mode: 'local_offline', persistedLocallyOnly: true });
      expect(
        trustedBridge.verifyOfflineReconnect(proofMsg, local, {
          expectedNonce: 'nonce_reconnect_0123456789abcdef',
          nowMs: now,
        }),
      ).toMatchObject({ ok: true, mode: 'local_offline', persistedLocallyOnly: true });
      expect(trustedBridge.prepareRedactedPush(makeRedactedPush(now))).toMatchObject({ ok: true, mode: 'local_offline', persistedLocallyOnly: true });

      // Still rejects invalid payloads offline
      expect(trustedBridge.pushSyncEnvelope(makeEncryptedEnvelope({ apiKey: 'key-0000' }))).toMatchObject({
        ok: false,
        mode: 'local_offline',
        code: 'FORBIDDEN_PLAINTEXT_FIELD',
      });

      // Pluggable adapter passthrough + defensive trust-root Buffer copy + hostile options Proxy guard
      const spkiCopyBuf = Buffer.from(ISSUER_KEYPAIR.publicKey.export({ format: 'der', type: 'spki' }));
      const bufBridge = new LocalOfflineCloudBridge({ trustedIssuerPublicKey: spkiCopyBuf });
      spkiCopyBuf.fill(0);
      expect(bufBridge.handleRevokeBroadcast(revokeMsg, local)).toMatchObject({ ok: true, mode: 'local_offline', persistedLocallyOnly: true });

      const hostileOpts = new Proxy({}, { ownKeys() { throw new Error('proxy-opts'); } }) as { expectedNonce: string };
      expect(bufBridge.verifyOfflineReconnect(proofMsg, local, hostileOpts)).toMatchObject({ ok: false, mode: 'local_offline', code: 'INVALID_INPUT' });

      const customBridge: CloudProtocolBridge = trustedBridge;
      expect(createDefaultCloudProtocolBridge(customBridge)).toBe(customBridge);
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('statically contains zero network imports/calls and zero forbidden desktop/commercial/deprecated imports', () => {
    const dir = path.resolve(process.cwd(), 'src', 'cloud-protocol');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual([
      'auth-trust.ts',
      'index.ts',
      'offline-bridge.ts',
      'revoke-push.ts',
      'sync-envelope.ts',
    ]);

    const forbiddenPatterns = [
      /node:(?:http|https|net|tls|dgram)\b/,
      /from\s+['"](?:http|https|net|tls|dgram)['"]/,
      /\bfetch\s*\(/,
      /\bWebSocket\b/,
      /\bXMLHttpRequest\b/,
      /\bcreateRequire\b/,
      /@tauri-apps\//,
      /@opcorbit\/plane1-/,
      /apps\/desktop\//,
      /@contracts\/platform-capability/,
      /@contracts\/ui-copy-guard/,
    ];

    for (const f of files) {
      const src = readFileSync(path.join(dir, f), 'utf8');
      for (const re of forbiddenPatterns) {
        expect(src, `${f} matched forbidden pattern ${re}`).not.toMatch(re);
      }
    }
  });
});

describe('EVAL-08 · Static compile-time guarantees & full public export coverage', () => {
  it('exercises all public runtime exports and enforces compile-time negative types', () => {
    const now = Date.now();
    expect(Object.keys(CloudProtocol).length).toBeGreaterThan(25);
    expect(ALLOWED_E2EE_ALGORITHMS).toEqual(['AES-256-GCM', 'XCHACHA20-POLY1305']);
    expect(ROLE_MAX_SCOPES.readonly).toEqual(['sync:read', 'revoke:receive']);
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject([])).toBe(false);
    expect(DeviceIdSchema.safeParse(DEVICE_ID).success).toBe(true);
    expect(StrictKeyIdSchema.safeParse(KEY_ID).success).toBe(true);
    expect(DeviceOwnershipSchema.safeParse('dedicated_personal').success).toBe(true);
    expect(CloudActorRoleSchema.safeParse('owner').success).toBe(true);
    expect(CloudRoleScopeSchema.safeParse('sync:read').success).toBe(true);
    expect(DeviceTrustRegistrationSchema.safeParse(makeRegistration(now)).success).toBe(true);
    expect(CloudAuthSessionSchema.safeParse(makeSession(now)).success).toBe(true);
    expect(E2eeAlgorithmSchema.safeParse('AES-256-GCM').success).toBe(true);
    expect(EncryptedSyncEnvelopeSchema.safeParse(makeEncryptedEnvelope()).success).toBe(true);
    expect(CloudRevokeReasonCodeSchema.safeParse('policy_revoked').success).toBe(true);
    expect(LocalEpochStateSchema.safeParse(makeLocalState()).success).toBe(true);
    expect(CloudRevokeBroadcastSchema.safeParse(makeSignedRevokeBroadcast(now)).success).toBe(true);
    expect(ServerReconnectEpochProofSchema.safeParse(makeSignedReconnectProof(now)).success).toBe(true);
    expect(PushIdSchema.safeParse('push_0123456789abcdef').success).toBe(true);
    expect(RedactedPushEventTypeSchema.safeParse('sync_wake').success).toBe(true);
    expect(RedactedPushPayloadSchema.safeParse(makeRedactedPush(now)).success).toBe(true);

    const validEnv = makeEncryptedEnvelope() as EncryptedSyncEnvelope;
    const validPush = makeRedactedPush(now) as RedactedPushPayload;
    const validSession = makeSession(now) as CloudAuthSession;

    // @ts-expect-error ForbidPlaintextKeys must block bodyText on EncryptedSyncEnvelope
    const _badEnvBody: EncryptedSyncEnvelope = { ...validEnv, bodyText: 'nope' };
    // @ts-expect-error ForbidPlaintextKeys must block apiKey on EncryptedSyncEnvelope
    const _badEnvKey: EncryptedSyncEnvelope = { ...validEnv, apiKey: 'key-0000' };
    // @ts-expect-error Weak algorithm 'none' must be unrepresentable at compile time
    const _badEnvAlg: EncryptedSyncEnvelope = { ...validEnv, algorithm: 'none' };
    // @ts-expect-error Free-text title must be rejected on RedactedPushPayload
    const _badPushTitle: RedactedPushPayload = { ...validPush, title: 'forbidden' };
    // @ts-expect-error ForbidPlaintextKeys must block bearerToken on CloudAuthSession
    const _badSessionToken: CloudAuthSession = { ...validSession, bearerToken: 'sec-0001' };
    // @ts-expect-error derivedLocally must be literal false on ServerReconnectEpochProof
    const _badProofLocal: ServerReconnectEpochProof['derivedLocally'] = true;
    // @ts-expect-error requireScreenClear must be literal true on CloudRevokeBroadcast
    const _badRevokeClear: CloudRevokeBroadcast['requireScreenClear'] = false;

    void [_badEnvBody, _badEnvKey, _badEnvAlg, _badPushTitle, _badSessionToken, _badProofLocal, _badRevokeClear];
  });
});
