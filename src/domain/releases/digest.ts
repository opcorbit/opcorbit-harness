import { createHash, timingSafeEqual } from 'node:crypto';
import {
  ThreeFieldReleasePayloadSchema,
  type ThreeFieldReleasePayload,
} from '@contracts/releases';

/**
 * Computes the deterministic SHA-256 hex digest over the exact 3 approved
 * stage 03->04 release fields.
 *
 * Canonical key ordering is frozen (`deliverableScope`, `requiredInputs`, `serviceName`)
 * and field values are preserved verbatim so even a single character tampering
 * produces a different digest.
 */
export function computeThreeFieldValueDigest(
  fields: ThreeFieldReleasePayload,
): string {
  const validated = ThreeFieldReleasePayloadSchema.parse(fields);
  const canonical = JSON.stringify({
    deliverableScope: validated.deliverableScope,
    requiredInputs: [...validated.requiredInputs],
    serviceName: validated.serviceName,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Constant-time SHA-256 hex digest equality check.
 */
export function constantTimeSha256Equals(a: string, b: string): boolean {
  const bufA = Buffer.from(a.padEnd(64, '0').slice(0, 64), 'utf8');
  const bufB = Buffer.from(b.padEnd(64, '0').slice(0, 64), 'utf8');
  const lenMatch = a.length === 64 && b.length === 64;
  return timingSafeEqual(bufA, bufB) && lenMatch;
}

/**
 * Recomputes the 3-field digest and compares in constant time against expectedDigest.
 */
export function verifyThreeFieldValueDigest(
  fields: ThreeFieldReleasePayload,
  expectedDigest: string,
): boolean {
  const parsed = ThreeFieldReleasePayloadSchema.safeParse(fields);
  if (!parsed.success) {
    return false;
  }
  const actual = computeThreeFieldValueDigest(parsed.data);
  return constantTimeSha256Equals(actual, expectedDigest);
}

/**
 * Deterministic SHA-256 hex digest over UTF-8 text or raw bytes.
 */
export function sha256Bytes(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
