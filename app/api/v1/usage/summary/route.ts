import { ExecutionModeSchema } from '@contracts/identity';
import {
  getMeteringRuntime,
  type UsagePeriodPreset,
} from '@/ai/metering';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const VALID_PERIODS = new Set<UsagePeriodPreset>([
  'all',
  'today',
  'last_7d',
  'this_month',
  'custom',
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const url = new URL(request.url);

  const projectId = url.searchParams.get('projectId')?.trim() || null;
  if (projectId && !runtime.policy.canAccessProject(actor, projectId)) {
    // G05 + US-066: never leak existence or totals of unauthorized projects
    return uniformNotFoundResponse(requestId);
  }

  const rawPeriod = (url.searchParams.get('period')?.trim() || 'all') as UsagePeriodPreset;
  if (!VALID_PERIODS.has(rawPeriod)) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: `Invalid period "${rawPeriod}" (expected all | today | last_7d | this_month | custom)`,
      requestId,
    });
  }

  const rawPath = url.searchParams.get('executionPath')?.trim() || null;
  let executionPath: 'byok' | 'n1x_vllm' | 'byos_internal_self_use' | null = null;
  if (rawPath) {
    const parsedPath = ExecutionModeSchema.safeParse(rawPath);
    if (!parsedPath.success) {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: `Invalid executionPath "${rawPath}"`,
        requestId,
      });
    }
    executionPath = parsedPath.data;
  }

  const botId = url.searchParams.get('botId')?.trim() || null;
  const conversationId = url.searchParams.get('conversationId')?.trim() || null;
  const workItemId = url.searchParams.get('workItemId')?.trim() || null;
  const model = url.searchParams.get('model')?.trim() || null;
  const connectionId = url.searchParams.get('connectionId')?.trim() || null;
  const startAt = url.searchParams.get('startAt')?.trim() || null;
  const endAt = url.searchParams.get('endAt')?.trim() || null;
  const timezone = url.searchParams.get('timezone')?.trim() || 'Asia/Shanghai';

  const metering = getMeteringRuntime();
  const summary = metering.rollup.summarizeForActor(actor, {
    projectId,
    botId,
    conversationId,
    workItemId,
    executionPath,
    model,
    connectionId,
    period: rawPeriod,
    startAt,
    endAt,
    timezone,
  });

  const accounts = metering.listAuthorizedAccounts(actor).filter((a) =>
    projectId ? a.projectId === projectId : true,
  );
  const reservations = metering.listAuthorizedReservations(actor, projectId);
  const limits = metering.budgetGuard.listLimits({
    tenantId: actor.tenantId,
    allowedProjectIds: actor.allowedProjectIds,
    projectId,
  });

  const canManageBudgets =
    actor.role === 'sme_owner' || actor.role === 'opportunity_approver';
  const blockingReasons: string[] = [];
  for (const res of reservations) {
    if (res.reservation.status === 'pending_remote_unknown') {
      blockingReasons.push(
        `存在待核未知费用预占 (${res.reservation.reservationId})，原预占已锁定`,
      );
    }
  }

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch,
      controlEpoch,
      allowedActions: canManageBudgets
        ? [
            'view_usage_summary',
            'configure_budget_limits',
            'execute_manual_close',
            'reconcile_release_reservation',
          ]
        : ['view_usage_summary'],
      blockingReasons,
    }),
    data: {
      ...summary,
      scopeVisibility: {
        actorId: actor.actorId,
        actorRole: actor.role,
        isOrgWide: actor.role === 'sme_owner',
        visibilityLabel:
          actor.role === 'sme_owner'
            ? '全企业授权视图'
            : '仅展示当前成员获准访问的项目范围',
      },
      accounts,
      limits,
      reservations,
    },
  });
}
