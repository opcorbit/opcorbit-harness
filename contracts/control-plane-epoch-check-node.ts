/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Node.js Server-Only Ed25519 Signing & Verification Adapter for `/control/v1/epoch-check`.
 * Explicitly separated from `contracts/control-plane-epoch-check.ts` and NEVER re-exported
 * from `contracts/index.ts`, keeping shared contracts 100% browser-bundleable.
 */

import {
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyLike,
} from 'node:crypto';
import {
  ControlEpochCheckResponseSchema,
  ControlEpochCheckUnsignedPayloadSchema,
  serializeEpochCheckSigningPayload,
  type ControlEpochCheckResponse,
  type ControlEpochCheckUnsignedPayload,
} from './control-plane-epoch-check';

export function signControlEpochCheckResponse(
  payload: ControlEpochCheckUnsignedPayload,
  ed25519PrivateKey: KeyLike,
): ControlEpochCheckResponse {
  const validated = ControlEpochCheckUnsignedPayloadSchema.parse(payload);
  const canonicalBytes = serializeEpochCheckSigningPayload(validated);
  const signature = cryptoSign(null, canonicalBytes, ed25519PrivateKey);
  return ControlEpochCheckResponseSchema.parse({
    ...validated,
    signatureBase64Url: signature.toString('base64url'),
  });
}

export function verifyControlEpochCheckResponseSignature(
  response: unknown,
  ed25519PublicKey: KeyLike,
):
  | { readonly ok: true; readonly data: ControlEpochCheckResponse }
  | { readonly ok: false; readonly reason: string } {
  const parsed = ControlEpochCheckResponseSchema.safeParse(response);
  if (!parsed.success) {
    return {
      ok: false,
      reason:
        parsed.error.issues[0]?.message ??
        'Invalid control epoch-check response schema',
    };
  }

  const { signatureBase64Url, ...unsigned } = parsed.data;
  const canonicalBytes = serializeEpochCheckSigningPayload(unsigned);
  const sigBytes = Buffer.from(signatureBase64Url, 'base64url');
  if (sigBytes.byteLength !== 64) {
    return {
      ok: false,
      reason: 'Ed25519 signature must decode to exactly 64 bytes',
    };
  }

  try {
    const valid = cryptoVerify(null, canonicalBytes, ed25519PublicKey, sigBytes);
    if (!valid) {
      return { ok: false, reason: 'Ed25519 signature verification failed' };
    }
    return { ok: true, data: parsed.data };
  } catch (err) {
    return {
      ok: false,
      reason:
        err instanceof Error
          ? err.message
          : 'Ed25519 signature verification error',
    };
  }
}
