import { z } from 'zod';
import {
  ControlEpochPartitionKeySchema,
  ControlRevocationReasonSchema,
} from './authorization';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  TenantIdSchema,
} from './identity';

export const ApiHttpStatusSchema = z.union([
  z.literal(200),
  z.literal(201),
  z.literal(202),
  z.literal(401),
  z.literal(403),
  z.literal(404),
  z.literal(409),
  z.literal(412),
  z.literal(422),
  z.literal(429),
  z.literal(503),
]);

export const ApiErrorCodeSchema = z.enum([
  'UNAUTHENTICATED_CLEAR_SCREEN',
  'FORBIDDEN_ACTION',
  'RESOURCE_NOT_FOUND',
  'CONFLICT_PARAMS_OR_INVALIDATED',
  'PRECONDITION_VERSION_MISMATCH',
  'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
  'QUOTA_OR_BUDGET_EXCEEDED',
  'CHANNEL_UNAVAILABLE_NO_FALLBACK',
  'CONTROL_EPOCH_STALE',
]);

export const ApiErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  status: ApiHttpStatusSchema,
  code: ApiErrorCodeSchema,
  message: z.string().min(1).max(300),
  requestId: z.string().min(6).max(128),
  operationId: z.string().min(6).max(128).nullable(),
  clearClientCache: z.boolean(),
});

/**
 * G05 Uniform 404 Contract:
 * Unauthorized resource IDs MUST return the exact same 404 status, code, and generic
 * message as nonexistent IDs so callers cannot infer existence of hidden items.
 */
export const UniformNotFoundErrorSchema = z
  .object({
    ok: z.literal(false),
    status: z.literal(404),
    code: z.literal('RESOURCE_NOT_FOUND'),
    message: z.literal('Resource not found'),
    requestId: z.string().min(6).max(128),
  })
  .strict();

export const ApiMetaStateSchema = z.object({
  workRev: z.number().int().nonnegative(),
  planRev: z.number().int().nonnegative(),
  graphRev: z.number().int().nonnegative(),
  nodeRev: z.number().int().nonnegative(),
  policyEpoch: EpochSchema,
  controlEpoch: EpochSchema,
  allowedActions: z.array(z.string().min(1).max(64)),
  blockingReasons: z.array(z.string().min(1).max(200)),
});

export function createApiSuccessEnvelopeSchema<T extends z.ZodType>(
  dataSchema: T,
) {
  return z.object({
    ok: z.literal(true),
    status: z.union([z.literal(200), z.literal(201), z.literal(202)]),
    requestId: z.string().min(6).max(128),
    operationId: z.string().min(6).max(128).nullable(),
    meta: ApiMetaStateSchema,
    data: dataSchema,
  });
}

export const SseEventTypeSchema = z.enum([
  'work.changed',
  'node.changed',
  'question.opened',
  'approval.invalidated',
  'usage.updated',
  'session.revoked',
]);

/**
 * SSE Authorized-Projection Event Frame (G05 + F02):
 * Carries strictly authorized resource IDs, monotonic seq/cursor, and
 * authorizedVisibleCount (NEVER leaks raw total counts containing hidden items).
 */
export const SseEventFrameSchema = z
  .object({
    seq: z.number().int().positive(),
    cursor: z.string().min(4).max(128),
    eventType: SseEventTypeSchema,
    tenantId: TenantIdSchema,
    resourceId: z.string().min(3).max(128),
    resourceVersion: z.number().int().nonnegative(),
    policyEpoch: EpochSchema,
    controlEpoch: EpochSchema,
    authorizedVisibleCount: z.number().int().nonnegative(),
    projectionScope: z.literal('caller_authorized_only'),
    emittedAt: IsoTimestampSchema,
  })
  .strict();

/**
 * C01 + Round 2 Patch-1 Dedicated Out-of-Event-Loop Revocation Ingress:
 * Endpoint: POST /control/v1/revoke
 * Bound to isolated loopback port or Unix socket, routed directly by reverse proxy
 * so main event-loop /api/v1 stalls (e.g. 500ms injection covering T0) never delay T0.
 */
export const CONTROL_REVOKE_PATH = '/control/v1/revoke' as const;

export const ControlRevokeRequestSchema = z.object({
  commandId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  opportunityId: z.string().min(3).max(64).nullable(),
  partitionKey: ControlEpochPartitionKeySchema,
  actorId: ActorIdSchema,
  reason: ControlRevocationReasonSchema,
  tightenOnly: z.literal(true),
  requestedAt: IsoTimestampSchema,
});

export const ControlRevokeResponseSchema = z
  .object({
    ok: z.literal(true),
    endpoint: z.literal(CONTROL_REVOKE_PATH),
    controlIngressBypassedMainLoop: z.literal(true),
    partitionKey: ControlEpochPartitionKeySchema,
    newControlEpoch: EpochSchema,
    t0AcceptedAtNs: z.string().regex(/^\d+$/),
    t1EpochPublishedAtNs: z.string().regex(/^\d+$/),
    localEffectLatencyMs: z.number().nonnegative(),
    eventLoopDelayP99Ms: z.number().nonnegative(),
    atomicsPublished: z.literal(true),
  })
  .superRefine((val, ctx) => {
    if (BigInt(val.t1EpochPublishedAtNs) < BigInt(val.t0AcceptedAtNs)) {
      ctx.addIssue({
        code: 'custom',
        path: ['t1EpochPublishedAtNs'],
        message: 't1EpochPublishedAtNs must be >= t0AcceptedAtNs',
      });
    }
  });

export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;
export type UniformNotFoundError = z.infer<typeof UniformNotFoundErrorSchema>;
export type ApiMetaState = z.infer<typeof ApiMetaStateSchema>;
export type SseEventFrame = z.infer<typeof SseEventFrameSchema>;
export type ControlRevokeRequest = z.infer<typeof ControlRevokeRequestSchema>;
export type ControlRevokeResponse = z.infer<typeof ControlRevokeResponseSchema>;
