import { z } from 'zod';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
  requireAuthContext,
} from '@/http';
import { generateUs049AcceptanceMatrix } from '../../../../../eval/scoring';

export const dynamic = 'force-dynamic';

const MilestoneQuerySchema = z.enum(['M4', 'M5a', 'M5b']);

/**
 * GET /api/v1/eval/summary
 * Returns the live verifiable `US-049` M4/M5 Acceptance Matrix & RC8 Statistical
 * Gate Scorecard (zero model calls; deterministic offline computation).
 * P1-1: Strictly authenticated via `requireAuthContext` (rejects anonymous with 401).
 */
export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const url = new URL(request.url);
  const rawMilestone = url.searchParams.get('milestone') ?? 'M4';
  const parsedMilestone = MilestoneQuerySchema.safeParse(rawMilestone);

  if (!parsedMilestone.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Query parameter "milestone" must be one of M4, M5a, M5b',
      requestId,
    });
  }

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  const matrix = generateUs049AcceptanceMatrix({
    milestone: parsedMilestone.data,
  });

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch,
      controlEpoch,
      allowedActions: ['inspect_eval_summary'],
    }),
    data: matrix,
  });
}
