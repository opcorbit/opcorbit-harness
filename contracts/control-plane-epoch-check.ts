/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Out-of-Loop Control Plane `/control/v1/epoch-check` Shared Contract (Role I Exclusive).
 * Consumed identically by both self-hosted lightweight US-001 and external `src/control-plane/control-worker.ts`.
 * Enforces strict lowercase `tenanta:*` partition format, two 400 validation error contracts
 * aligned with `control-worker.ts`, and Ed25519 canonical signing/verification.
 */

import {
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyLike,
} from 'node:crypto';
import { z } from 'zod';
import { ControlEpochPartitionKeySchema } from './authorization';
import {
  EpochSchema,
  IsoTimestampSchema,
  SessionIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';

export const CONTROL_EPOCH_CHECK_PATH = '/control/v1/epoch-check' as const;
export const CONTROL_EPOCH_CHECK_SIGNING_DOMAIN =
  'opcorbit.control.epoch-check.v1' as const;

export const LowercaseOpportunityIdSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(
    /^[a-z0-9][a-z0-9_-]*$/,
    'opportunityId must be strictly lowercase alphanumeric with _ or -',
  );

export const ControlEpochCheckRequestSchema = z
  .object({
    tenantId: TenantIdSchema,
    opportunityId: LowercaseOpportunityIdSchema.nullable(),
    partitionKey: ControlEpochPartitionKeySchema,
    expectedMinControlEpoch: EpochSchema.optional(),
    targetSessionId: SessionIdSchema.optional(),
    nonce: z
      .string()
      .min(16)
      .max(128)
      .regex(/^[A-Za-z0-9._-]+$/, 'nonce must use URL-safe identifier characters'),
    requestedAt: IsoTimestampSchema,
  })
  .strict();

export type ControlEpochCheckRequest = z.infer<
  typeof ControlEpochCheckRequestSchema
>;

export const ControlEpochCheckValidationErrorCodeSchema = z.enum([
  'INVALID_EPOCH_CHECK_SCHEMA',
  'PARTITION_KEY_MISMATCH',
]);

export type ControlEpochCheckValidationErrorCode = z.infer<
  typeof ControlEpochCheckValidationErrorCodeSchema
>;

export const ControlEpochCheckErrorResponseSchema = z
  .object({
    ok: z.literal(false),
    status: z.literal(400),
    code: ControlEpochCheckValidationErrorCodeSchema,
    message: z.string().min(1).max(300),
  })
  .strict();

export type ControlEpochCheckErrorResponse = z.infer<
  typeof ControlEpochCheckErrorResponseSchema
>;

export const ControlEpochCheckUnsignedPayloadSchema = z
  .object({
    ok: z.literal(true),
    endpoint: z.literal(CONTROL_EPOCH_CHECK_PATH),
    deploymentId: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[a-z0-9][a-z0-9._:-]*$/i),
    issuerFingerprint: Sha256HexSchema,
    tenantId: TenantIdSchema,
    opportunityId: LowercaseOpportunityIdSchema.nullable(),
    partitionKey: ControlEpochPartitionKeySchema,
    currentControlEpoch: EpochSchema,
    globalControlEpoch: EpochSchema,
    targetSessionId: SessionIdSchema.nullable(),
    targetSessionRevoked: z.boolean().nullable(),
    nonce: z
      .string()
      .min(16)
      .max(128)
      .regex(/^[A-Za-z0-9._-]+$/),
    checkedAt: IsoTimestampSchema,
    signatureAlg: z.literal('Ed25519'),
    keyId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/),
  })
  .strict()
  .superRefine((val, ctx) => {
    const expectedPartition = formatControlPartitionKey(
      val.tenantId,
      val.opportunityId,
    );
    if (val.partitionKey !== expectedPartition) {
      ctx.addIssue({
        code: 'custom',
        path: ['partitionKey'],
        message: `partitionKey "${val.partitionKey}" must match "${expectedPartition}"`,
      });
    }
    if (val.targetSessionId === null && val.targetSessionRevoked !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['targetSessionRevoked'],
        message:
          'targetSessionRevoked must be null when targetSessionId is null',
      });
    }
    if (val.targetSessionId !== null && val.targetSessionRevoked === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['targetSessionRevoked'],
        message:
          'targetSessionRevoked must be boolean when targetSessionId is provided',
      });
    }
  });

export type ControlEpochCheckUnsignedPayload = z.infer<
  typeof ControlEpochCheckUnsignedPayloadSchema
>;

export const ControlEpochCheckResponseSchema =
  ControlEpochCheckUnsignedPayloadSchema.extend({
    signatureBase64Url: z
      .string()
      .min(64)
      .max(256)
      .regex(
        /^[A-Za-z0-9_-]+$/,
        'Ed25519 signature must be unpadded base64url encoded',
      ),
  }).strict();

export type ControlEpochCheckResponse = z.infer<
  typeof ControlEpochCheckResponseSchema
>;

export function formatControlPartitionKey(
  tenantId: string,
  opportunityId: string | null,
): string {
  return `${tenantId}:${opportunityId ?? '*'}`;
}

export type ControlEpochCheckValidationResult =
  | { readonly ok: true; readonly data: ControlEpochCheckRequest }
  | { readonly ok: false; readonly error: ControlEpochCheckErrorResponse };

/**
 * Two-stage 400 validation matching `src/control-plane/control-worker.ts`:
 * 1. Schema validation (enforces strict lowercase `tenanta:*` & field constraints) -> 400 `INVALID_EPOCH_CHECK_SCHEMA`
 * 2. Partition key binding (`partitionKey === `${tenantId}:${opportunityId ?? '*'}`) -> 400 `PARTITION_KEY_MISMATCH`
 */
export function validateControlEpochCheckRequest(
  raw: unknown,
): ControlEpochCheckValidationResult {
  const parsed = ControlEpochCheckRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        ok: false,
        status: 400,
        code: 'INVALID_EPOCH_CHECK_SCHEMA',
        message:
          parsed.error.issues[0]?.message ??
          'Invalid control epoch-check payload',
      },
    };
  }

  const req = parsed.data;
  const expectedPartitionKey = formatControlPartitionKey(
    req.tenantId,
    req.opportunityId,
  );
  if (req.partitionKey !== expectedPartitionKey) {
    return {
      ok: false,
      error: {
        ok: false,
        status: 400,
        code: 'PARTITION_KEY_MISMATCH',
        message: `partitionKey "${req.partitionKey}" must match "${expectedPartitionKey}"`,
      },
    };
  }

  return { ok: true, data: req };
}

/**
 * Deterministic canonical UTF-8 payload serialization for Ed25519 signing/verification.
 * Fixed field order, unambiguous null sentinels, zero JSON key-order ambiguity.
 */
export function serializeEpochCheckSigningPayload(
  payload: ControlEpochCheckUnsignedPayload,
): Buffer {
  const validated = ControlEpochCheckUnsignedPayloadSchema.parse(payload);
  const lines = [
    CONTROL_EPOCH_CHECK_SIGNING_DOMAIN,
    `endpoint=${validated.endpoint}`,
    `deploymentId=${validated.deploymentId}`,
    `issuerFingerprint=${validated.issuerFingerprint}`,
    `tenantId=${validated.tenantId}`,
    `opportunityId=${validated.opportunityId ?? ''}`,
    `partitionKey=${validated.partitionKey}`,
    `currentControlEpoch=${validated.currentControlEpoch}`,
    `globalControlEpoch=${validated.globalControlEpoch}`,
    `targetSessionId=${validated.targetSessionId ?? ''}`,
    `targetSessionRevoked=${
      validated.targetSessionRevoked === null
        ? 'null'
        : String(validated.targetSessionRevoked)
    }`,
    `nonce=${validated.nonce}`,
    `checkedAt=${validated.checkedAt}`,
    `signatureAlg=${validated.signatureAlg}`,
    `keyId=${validated.keyId}`,
  ];
  return Buffer.from(lines.join('\n'), 'utf8');
}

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
): { readonly ok: true; readonly data: ControlEpochCheckResponse } | {
  readonly ok: false;
  readonly reason: string;
} {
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
