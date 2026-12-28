import { z } from 'zod';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  extractIdempotencyKey,
  getRuntimeState,
  idempotencyKeyRequiredResponse,
  requireAuthContext,
} from '@/http';
import {
  resolveRecoveryTestDatabaseUrl,
  runIsolatedPgRecoveryRehearsal,
  type IsolatedPgRecoveryRehearsalResult,
} from '../rehearsal-engine';

export const dynamic = 'force-dynamic';

const RehearsalRequestBodySchema = z
  .object({
    leaseFenceN: z.number().int().positive().max(10_000).optional(),
  })
  .optional();

let latestRehearsalResult: IsolatedPgRecoveryRehearsalResult | null = null;

/**
 * GET /api/v1/recovery/rehearsal
 * Returns the latest isolated PG 18 recovery rehearsal report (`US-048`, `US-106`, `#07`).
 */
export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(actor.tenantId, null);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch,
      controlEpoch,
      allowedActions: ['run_isolated_recovery_rehearsal'],
    }),
    data: {
      testDatabaseConfigured: resolveRecoveryTestDatabaseUrl() !== null,
      latestRehearsal: latestRehearsalResult,
    },
  });
}

/**
 * POST /api/v1/recovery/rehearsal
 * Executes a live isolated PostgreSQL 18 snapshot & restore rehearsal against
 * `opcorbit_harness_test` with a fresh out-of-snapshot `recoveryId` (`US-048`, `US-106`, `#07`).
 */
export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  if (
    actor.role !== 'sme_owner' &&
    actor.role !== 'opportunity_approver'
  ) {
    return apiErrorResponse({
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message:
        'Only sme_owner or opportunity_approver may trigger an isolated recovery rehearsal',
      requestId,
    });
  }

  // P1 Dual-Lock: Validate Idempotency-Key (400) BEFORE checking DB availability (503)
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }

  let body: z.infer<typeof RehearsalRequestBodySchema> = undefined;
  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      const raw: unknown = await request.json();
      const parsed = RehearsalRequestBodySchema.safeParse(raw);
      if (!parsed.success) {
        return apiErrorResponse({
          status: 422,
          code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
          message:
            parsed.error.issues[0]?.message ?? 'Invalid rehearsal parameters',
          requestId,
        });
      }
      body = parsed.data;
    } catch {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: 'Invalid JSON request body',
        requestId,
      });
    }
  }

  const testDbUrl = resolveRecoveryTestDatabaseUrl();
  if (!testDbUrl) {
    return apiErrorResponse({
      status: 503,
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message:
        'Isolated PostgreSQL 18 test database (DATABASE_URL_TEST) is not configured; refusing to fall back to production or mock state',
      requestId,
    });
  }

  try {
    const result = await runIsolatedPgRecoveryRehearsal({
      connectionString: testDbUrl,
      leaseFenceN: body?.leaseFenceN,
    });
    latestRehearsalResult = result;

    const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
    const controlEpoch = runtime.controlPlane.getControlEpoch(
      actor.tenantId,
      null,
    );

    return apiSuccessResponse({
      status: 200,
      requestId,
      meta: buildDefaultMeta({
        policyEpoch,
        controlEpoch,
        allowedActions: ['run_isolated_recovery_rehearsal'],
      }),
      data: result,
    });
  } catch (err) {
    return apiErrorResponse({
      status: 503,
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message:
        err instanceof Error
          ? err.message
          : 'Isolated PG 18 recovery rehearsal failed',
      requestId,
    });
  }
}
