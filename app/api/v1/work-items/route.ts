import { NextResponse } from 'next/server';
import { z } from 'zod';
import { WorkNodeSchema } from '@contracts/commands';
import {
  WorkGraphError,
  computeLockOrder,
  computeTopologicalOrder,
  createManagedWorkGraph,
} from '@/orchestration';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
  type StoredIdempotencyRecord,
} from '@/http';

export const dynamic = 'force-dynamic';

const CreateWorkItemBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  workItemId: z.string().min(4).max(64),
  projectId: z.string().min(3).max(64).optional(),
  totalBudgetCapCents: z.number().int().nonnegative().default(2000),
  maxActiveSlots: z.number().int().optional(),
  allowRecursion: z.boolean().optional(),
  nodes: z.array(WorkNodeSchema),
});

type PreparedWorkItemReceipt = Readonly<{
  status: 201;
  headers: Headers;
  body: string;
}>;

async function prepareWorkItemReceipt(
  params: Omit<Parameters<typeof apiSuccessResponse>[0], 'status'>,
): Promise<PreparedWorkItemReceipt> {
  const status = 201;
  const response = apiSuccessResponse({ ...params, status });
  // Keep the wire JSON from the shared formatter. The caller gets a fresh body stream.
  return { status, headers: response.headers, body: await response.text() };
}

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const items = runtime.listAuthorizedWorkGraphs(actor).map((managed) => ({
    ...managed,
    topologicalOrder: computeTopologicalOrder(managed.graph),
    lockOrder: computeLockOrder(managed.graph.nodes),
  }));

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['create_work_item', 'view_work_item'],
    }),
    data: {
      workItems: items,
      authorizedTotalCount: items.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid JSON request body',
      requestId,
    });
  }

  const parsed = CreateWorkItemBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid S1 work graph payload',
      requestId,
    });
  }

  const projectId = parsed.data.projectId ?? actor.allowedProjectIds[0];
  if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `work-items:post:${parsed.data.workItemId}`;
  const paramsHash = computeCanonicalParamsHash({
    workItemId: parsed.data.workItemId,
    projectId,
    totalBudgetCapCents: parsed.data.totalBudgetCapCents,
    nodes: parsed.data.nodes,
  });

  const idem = runtime.checkIdempotency({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
  });

  if (idem.kind === 'conflict') {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: idem.reason,
      requestId,
      operationId,
    });
  }

  if (idem.kind === 'replay') {
    return NextResponse.json(idem.record.body, {
      status: idem.record.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
      },
    });
  }

  if (runtime.workGraphs.has(parsed.data.workItemId)) {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: `Work item "${parsed.data.workItemId}" already exists`,
      requestId,
      operationId,
    });
  }

  try {
    const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
    const controlEpoch = runtime.controlPlane.getControlEpoch(actor.tenantId, null);
    const managed = createManagedWorkGraph({
      workItemId: parsed.data.workItemId,
      tenantId: actor.tenantId,
      projectId,
      nodes: parsed.data.nodes,
      totalBudgetCapCents: parsed.data.totalBudgetCapCents,
      maxActiveSlots: parsed.data.maxActiveSlots,
      allowRecursion: parsed.data.allowRecursion,
      policyEpoch,
      controlEpoch,
    });

    runtime.saveWorkGraph(managed, 'work.changed');

    const receipt = await prepareWorkItemReceipt({
      requestId,
      operationId,
      etagVersion: managed.graph.graphRev,
      meta: buildDefaultMeta({
        workRev: managed.graph.workRev,
        planRev: managed.graph.planRev,
        graphRev: managed.graph.graphRev,
        policyEpoch,
        controlEpoch,
        allowedActions: ['dispatch_node', 'tighten_plan_only', 'create_handoff_r0'],
      }),
      data: {
        workItem: managed,
        topologicalOrder: computeTopologicalOrder(managed.graph),
        lockOrder: computeLockOrder(managed.graph.nodes),
      },
    });

    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: receipt.status,
      body: JSON.parse(receipt.body) as StoredIdempotencyRecord['body'],
      etagVersion: managed.graph.graphRev,
      createdAt: new Date().toISOString(),
    });

    return new NextResponse(receipt.body, {
      status: receipt.status,
      headers: receipt.headers,
    });
  } catch (err) {
    if (err instanceof WorkGraphError) {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Failed to create work graph',
      requestId,
      operationId,
    });
  }
}
