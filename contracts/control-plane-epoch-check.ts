/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Out-of-Loop Control Plane `/control/v1/epoch-check` Shared Contract (Role I Exclusive).
 * 100% browser-bundleable & host-agnostic (ZERO `node:*` imports).
 * Node.js Ed25519 sign/verify helpers live separately in `contracts/control-plane-epoch-check-node.ts`
 * and are NEVER re-exported from `contracts/index.ts`.
 */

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
export const CONTROL_EPOCH_CHECK_MAX_ERROR_MESSAGE_LEN = 300 as const;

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
    message: z.string().min(1).max(CONTROL_EPOCH_CHECK_MAX_ERROR_MESSAGE_LEN),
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

const DEFAULT_ERROR_MESSAGES: Readonly<
  Record<ControlEpochCheckValidationErrorCode, string>
> = {
  INVALID_EPOCH_CHECK_SCHEMA:
    'Invalid control epoch-check request payload schema',
  PARTITION_KEY_MISMATCH:
    'partitionKey does not match "<tenantId>:<opportunityId|*>"',
};

function boundPublicErrorMessage(
  code: ControlEpochCheckValidationErrorCode,
  rawMessage?: string,
): string {
  const collapsed = (rawMessage ?? '').replace(/\s+/g, ' ').trim();
  const base = collapsed.length > 0 ? collapsed : DEFAULT_ERROR_MESSAGES[code];
  if (base.length <= CONTROL_EPOCH_CHECK_MAX_ERROR_MESSAGE_LEN) {
    return base;
  }
  return `${base.slice(0, CONTROL_EPOCH_CHECK_MAX_ERROR_MESSAGE_LEN - 3)}...`;
}

/**
 * Single authoritative 400 error factory for both validation error classes.
 * Always bounds `message` to <= 300 chars and self-validates against `ControlEpochCheckErrorResponseSchema`.
 */
export function createControlEpochCheckErrorResponse(
  code: ControlEpochCheckValidationErrorCode,
  rawMessage?: string,
): ControlEpochCheckErrorResponse {
  return ControlEpochCheckErrorResponseSchema.parse({
    ok: false,
    status: 400,
    code,
    message: boundPublicErrorMessage(code, rawMessage),
  });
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
    const firstIssue = parsed.error.issues[0];
    const message =
      firstIssue?.code === 'unrecognized_keys'
        ? `Unrecognized field(s) in control epoch-check request (${firstIssue.keys.length} unexpected key(s))`
        : firstIssue?.message;
    return {
      ok: false,
      error: createControlEpochCheckErrorResponse(
        'INVALID_EPOCH_CHECK_SCHEMA',
        message,
      ),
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
      error: createControlEpochCheckErrorResponse(
        'PARTITION_KEY_MISMATCH',
        `partitionKey "${req.partitionKey}" must match "${expectedPartitionKey}"`,
      ),
    };
  }

  return { ok: true, data: req };
}

/**
 * Deterministic canonical UTF-8 payload string for Ed25519 signing/verification.
 * Fixed field order, unambiguous null sentinels, zero JSON key-order ambiguity.
 */
export function serializeEpochCheckSigningPayloadString(
  payload: ControlEpochCheckUnsignedPayload,
): string {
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
  return lines.join('\n');
}

const UTF8_ENCODER = new TextEncoder();

/**
 * Deterministic canonical UTF-8 bytes (`Uint8Array`) for cross-runtime Ed25519 signing/verification.
 */
export function serializeEpochCheckSigningPayload(
  payload: ControlEpochCheckUnsignedPayload,
): Uint8Array {
  return UTF8_ENCODER.encode(serializeEpochCheckSigningPayloadString(payload));
}
