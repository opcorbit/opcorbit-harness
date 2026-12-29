import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  CollabS1Error,
  SingleActiveSlotError,
  WorkGraphError,
  approveSpecialistDelegation,
  cancelWorkPreservingHistory,
  commitTemporaryTeamS1,
  completeBranchWithVersionFence,
  confirmSteeringConstraint,
  createIncidentTriageCollab,
  dispatchNextInS1,
  evaluateIncidentTriageReadiness,
  getCollabS1Service,
  insertUrgentTaskS1,
  proposeSpecialistDelegation,
  recordPostRevokeArbitration,
  recordSteeringConstraint,
  registerDesignPrerequisiteGate,
  resolveDesignPrerequisiteGate,
  retryMissingOrFailedBranchesS1,
  reviseSingleBranchScope,
  setPlanOnlyMode,
  splitWorkBranches,
} from '@/orchestration';
import { getDeviceTrustService } from '@/policy';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const BranchActionBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('toggle_plan_only'),
    operationId: z.string().min(6).max(128).optional(),
    enabled: z.boolean(),
    reason: z.string().min(1).max(300).default('切换只规划模式'),
  }),
  z.object({
    action: z.literal('split_branches'),
    operationId: z.string().min(6).max(128).optional(),
    parentNodeId: z.string().min(3).max(64),
    branches: z
      .array(
        z.object({
          nodeId: z.string().min(3).max(64),
          title: z.string().min(1).max(160),
          budgetCapCents: z.number().int().nonnegative(),
          requiredForClosure: z.boolean().optional(),
          allowedMaterials: z.array(z.string()).optional(),
        }),
      )
      .min(1),
  }),
  z.object({
    action: z.literal('steer_constraint'),
    operationId: z.string().min(6).max(128).optional(),
    instruction: z.string().min(1).max(300),
    enforcePlanOnly: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('confirm_constraint'),
    operationId: z.string().min(6).max(128).optional(),
    constraintId: z.string().min(4).max(64),
  }),
  z.object({
    action: z.literal('cancel_with_history'),
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(1).max(300),
  }),
  z.object({
    action: z.literal('propose_delegation'),
    operationId: z.string().min(6).max(128).optional(),
    parentBotId: z.string().min(3).max(64),
    targetBotId: z.string().min(3).max(64),
    nodeId: z.string().min(3).max(64),
    goal: z.string().min(1).max(300),
    allowedFields: z.array(z.string().min(1)).min(1),
    budgetCapCents: z.number().int().nonnegative(),
    deliverableFormat: z.string().min(1).max(120),
    destination: z.string().min(1).max(120),
    botAvailable: z.boolean().optional(),
    inheritsCreatorPrivileges: z.boolean().optional(),
    sharesRawLoginState: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('approve_delegation'),
    operationId: z.string().min(6).max(128).optional(),
    delegationId: z.string().min(4).max(64),
  }),
  z.object({
    action: z.literal('insert_urgent'),
    operationId: z.string().min(6).max(128).optional(),
    nodeId: z.string().min(3).max(64),
    title: z.string().min(1).max(160),
    kind: z
      .enum(['plan_split', 'branch_execution', 'merge_synthesis', 'blind_review'])
      .optional(),
    dependsOnNodeIds: z.array(z.string().min(3).max(64)).optional(),
    blocksDownstreamNodeIds: z.array(z.string().min(3).max(64)).optional(),
    budgetCapCents: z.number().int().nonnegative(),
    reason: z.string().min(1).max(300),
  }),
  z.object({
    action: z.literal('dispatch_next'),
    operationId: z.string().min(6).max(128).optional(),
    executionId: z.string().min(6).max(128),
    preferredNodeId: z.string().min(3).max(64).optional(),
  }),
  z.object({
    action: z.literal('retry_missing'),
    operationId: z.string().min(6).max(128).optional(),
    targetNodeIds: z.array(z.string().min(3).max(64)).optional(),
  }),
  z.object({
    action: z.literal('register_design_gate'),
    operationId: z.string().min(6).max(128).optional(),
    designThreadId: z.string().min(3).max(128),
    requiredVersionLabel: z.string().min(1).max(64),
    previousVersionLabel: z.string().max(64).nullable().optional(),
    waitingForActorId: z.string().min(3).max(64),
  }),
  z.object({
    action: z.literal('resolve_design_gate'),
    operationId: z.string().min(6).max(128).optional(),
    gateId: z.string().min(4).max(64),
    approvedVersionLabel: z.string().nullable(),
    approvedArtifactSha8: z.string().nullable(),
    authorityValid: z.boolean(),
    supersededByNewerVersion: z.boolean().optional(),
    adoptedItems: z.array(z.string()).optional(),
  }),
  z.object({
    action: z.literal('commit_team'),
    operationId: z.string().min(6).max(128).optional(),
    parentNodeId: z.string().min(3).max(64),
    members: z
      .array(
        z.object({
          nodeId: z.string().min(3).max(64),
          botId: z.string().min(3).max(64),
          title: z.string().min(1).max(160),
          authorized: z.boolean(),
          allowedMaterials: z.array(z.string()),
          question: z.string().min(1),
          deliverableFormat: z.string().min(1),
          modelLabel: z.string().min(1),
          destination: z.string().min(1),
          requiredForClosure: z.boolean(),
          budgetCapCents: z.number().int().nonnegative(),
          spawnsUnauthorizedSubBot: z.boolean().optional(),
        }),
      )
      .min(1),
  }),
  z.object({
    action: z.literal('revise_branch_scope'),
    operationId: z.string().min(6).max(128).optional(),
    nodeId: z.string().min(3).max(64),
    previousRequirement: z.string().min(1).max(300),
    newRequirement: z.string().min(1).max(300),
  }),
  z.object({
    action: z.literal('complete_branch_fenced'),
    operationId: z.string().min(6).max(128).optional(),
    nodeId: z.string().min(3).max(64),
    branchVersion: z.number().int().positive(),
    deliverableDigest: z.string().optional(),
    sanitizedSummary: z.string().optional(),
  }),
  z.object({
    action: z.literal('arbitrate_post_revoke'),
    operationId: z.string().min(6).max(128).optional(),
    decisionAction: z.enum([
      'adopt_branch',
      'reject_with_reason',
      'request_evidence',
      'resume_authorized_scope',
    ]),
    targetNodeIds: z.array(z.string().min(3).max(64)),
    rationale: z.string().min(1).max(400),
  }),
  z.object({
    action: z.literal('link_incident_triage'),
    operationId: z.string().min(6).max(128).optional(),
    incidentCycleId: z.string().min(6).max(128),
    totalBudgetCapCents: z.number().int().nonnegative(),
    allowedReadOnlyTools: z.array(z.string().min(1)),
    checks: z
      .array(
        z.object({
          nodeId: z.string().min(3).max(64),
          title: z.string().min(1).max(160),
          budgetCapCents: z.number().int().nonnegative(),
          allowedMaterials: z.array(z.string()),
          missingPermissionReason: z.string().optional(),
        }),
      )
      .min(1),
    escalatedToRole: z.enum(['sme_owner', 'opportunity_approver']).nullable().optional(),
    escalationDecisionNote: z.string().nullable().optional(),
  }),
]);

type BranchSuccessReceipt = Readonly<{
  bodyText: string;
  init: Readonly<Pick<Response, 'status' | 'statusText' | 'headers'>>;
}>;

async function prepareBranchSuccessReceipt<TData>(
  params: Parameters<typeof apiSuccessResponse<TData>>[0],
): Promise<BranchSuccessReceipt> {
  const formatted = apiSuccessResponse(params);
  // Consume the formatter's stream here so the caller receives a fresh body.
  return {
    bodyText: await formatted.text(),
    init: {
      status: formatted.status,
      statusText: formatted.statusText,
      headers: formatted.headers,
    },
  };
}

function checkOptionalDeviceTrust(
  request: Request,
  tenantId: string,
  actorId: string,
  requestId: string,
): NextResponse | null {
  const deviceTrustId = request.headers.get('x-opcorbit-device-trust-id')?.trim();
  if (!deviceTrustId) return null;
  const deviceToken = request.headers.get('x-opcorbit-device-token')?.trim() ?? '';
  const check = getDeviceTrustService().verifyDeviceAccess({
    deviceTrustId,
    deviceToken,
    tenantId,
    actorId,
    vector: 'api_request',
  });
  if (!check.allowed) {
    return apiErrorResponse({
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: check.reason,
      requestId,
      clearClientCache: true,
    });
  }
  return null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const deviceDenial = checkOptionalDeviceTrust(
    request,
    actor.tenantId,
    actor.actorId,
    requestId,
  );
  if (deviceDenial) return deviceDenial;

  const { id } = await context.params;
  const managed = runtime.getAuthorizedWorkGraph(actor, id);
  if (!managed) {
    return uniformNotFoundResponse(requestId);
  }

  const collabService = getCollabS1Service();
  const session = collabService.getOrCreateFromGraph(managed);

  return apiSuccessResponse({
    requestId,
    etagVersion: session.managed.graph.graphRev,
    meta: buildDefaultMeta({
      workRev: session.managed.graph.workRev,
      planRev: session.managed.graph.planRev,
      graphRev: session.managed.graph.graphRev,
      policyEpoch: session.managed.policyEpoch,
      controlEpoch: session.managed.controlEpoch,
      allowedActions: session.planOnlyMode
        ? ['toggle_plan_only', 'insert_urgent', 'arbitrate_post_revoke']
        : ['dispatch_next', 'insert_urgent', 'retry_missing', 'split_branches'],
    }),
    data: {
      session,
      incidentReadiness: session.incidentLinkage
        ? evaluateIncidentTriageReadiness(session)
        : null,
    },
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const deviceDenial = checkOptionalDeviceTrust(
    request,
    actor.tenantId,
    actor.actorId,
    requestId,
  );
  if (deviceDenial) return deviceDenial;

  const { id } = await context.params;
  const managed = runtime.getAuthorizedWorkGraph(actor, id);
  if (!managed) {
    return uniformNotFoundResponse(requestId);
  }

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

  const parsed = BranchActionBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid branch action payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `work-items:${id}:branches`;
  const paramsHash = computeCanonicalParamsHash({
    workItemId: id,
    payload: parsed.data,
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

  const collabService = getCollabS1Service();
  const current = collabService.getOrCreateFromGraph(managed);

  const ifMatchHeader = request.headers.get('if-match');
  if (ifMatchHeader !== null) {
    const ifMatch = parseIfMatchVersion(ifMatchHeader);
    if (
      ifMatch.state !== 'valid' ||
      ifMatch.version !== current.managed.graph.graphRev
    ) {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected "v${current.managed.graph.graphRev}"`,
        requestId,
        operationId,
      });
    }
  }

  try {
    let updated = current;
    let extra: Record<string, unknown> = {};

    switch (parsed.data.action) {
      case 'toggle_plan_only':
        updated = setPlanOnlyMode(current, {
          enabled: parsed.data.enabled,
          actorId: actor.actorId,
          reason: parsed.data.reason,
        });
        break;
      case 'split_branches':
        updated = splitWorkBranches(current, {
          actorId: actor.actorId,
          parentNodeId: parsed.data.parentNodeId,
          branches: parsed.data.branches,
        });
        break;
      case 'steer_constraint':
        updated = recordSteeringConstraint(current, {
          actorId: actor.actorId,
          instruction: parsed.data.instruction,
          enforcePlanOnly: parsed.data.enforcePlanOnly,
        });
        break;
      case 'confirm_constraint':
        updated = confirmSteeringConstraint(current, {
          constraintId: parsed.data.constraintId,
          confirmerActorId: actor.actorId,
        });
        break;
      case 'cancel_with_history':
        updated = cancelWorkPreservingHistory(current, {
          actorId: actor.actorId,
          reason: parsed.data.reason,
        });
        break;
      case 'propose_delegation': {
        const res = proposeSpecialistDelegation(current, {
          actorId: actor.actorId,
          ...parsed.data,
        });
        updated = res.session;
        extra = { proposal: res.proposal };
        break;
      }
      case 'approve_delegation':
        updated = approveSpecialistDelegation(current, {
          delegationId: parsed.data.delegationId,
          approverActorId: actor.actorId,
        });
        break;
      case 'insert_urgent': {
        const res = insertUrgentTaskS1(current, {
          actorId: actor.actorId,
          nodeId: parsed.data.nodeId,
          title: parsed.data.title,
          kind: parsed.data.kind,
          dependsOnNodeIds: parsed.data.dependsOnNodeIds,
          blocksDownstreamNodeIds: parsed.data.blocksDownstreamNodeIds,
          budgetCapCents: parsed.data.budgetCapCents,
          reason: parsed.data.reason,
        });
        updated = res.session;
        extra = {
          queuedBehindActiveNodeId: res.queuedBehindActiveNodeId,
          supersededInFlightNodeIds: res.supersededInFlightNodeIds,
          unaffectedNodeIds: res.unaffectedNodeIds,
        };
        break;
      }
      case 'dispatch_next': {
        const res = dispatchNextInS1(current, {
          actorId: actor.actorId,
          executionId: parsed.data.executionId,
          preferredNodeId: parsed.data.preferredNodeId,
        });
        updated = res.session;
        extra = { dispatchedNodeId: res.dispatchedNodeId };
        break;
      }
      case 'retry_missing': {
        const res = retryMissingOrFailedBranchesS1(current, {
          actorId: actor.actorId,
          targetNodeIds: parsed.data.targetNodeIds,
        });
        updated = res.session;
        extra = { retryResult: res.result };
        break;
      }
      case 'register_design_gate': {
        const res = registerDesignPrerequisiteGate(current, {
          actorId: actor.actorId,
          designThreadId: parsed.data.designThreadId,
          requiredVersionLabel: parsed.data.requiredVersionLabel,
          previousVersionLabel: parsed.data.previousVersionLabel,
          waitingForActorId: parsed.data.waitingForActorId,
        });
        updated = res.session;
        extra = { gate: res.gate };
        break;
      }
      case 'resolve_design_gate': {
        const res = resolveDesignPrerequisiteGate(current, {
          gateId: parsed.data.gateId,
          actorId: actor.actorId,
          approvedVersionLabel: parsed.data.approvedVersionLabel,
          approvedArtifactSha8: parsed.data.approvedArtifactSha8,
          authorityValid: parsed.data.authorityValid,
          supersededByNewerVersion: parsed.data.supersededByNewerVersion,
          adoptedItems: parsed.data.adoptedItems,
        });
        updated = res.session;
        extra = {
          satisfied: res.satisfied,
          waitingReason: res.waitingReason,
        };
        break;
      }
      case 'commit_team': {
        const res = commitTemporaryTeamS1(current, {
          actorId: actor.actorId,
          parentNodeId: parsed.data.parentNodeId,
          members: parsed.data.members,
        });
        updated = res.session;
        extra = { teamPreview: res.teamPreview };
        break;
      }
      case 'revise_branch_scope': {
        const res = reviseSingleBranchScope(current, {
          actorId: actor.actorId,
          nodeId: parsed.data.nodeId,
          previousRequirement: parsed.data.previousRequirement,
          newRequirement: parsed.data.newRequirement,
        });
        updated = res.session;
        extra = { revision: res.revision };
        break;
      }
      case 'complete_branch_fenced':
        updated = completeBranchWithVersionFence(current, {
          nodeId: parsed.data.nodeId,
          branchVersion: parsed.data.branchVersion,
          deliverableDigest: parsed.data.deliverableDigest,
          sanitizedSummary: parsed.data.sanitizedSummary,
        });
        break;
      case 'arbitrate_post_revoke': {
        const res = recordPostRevokeArbitration(current, {
          actorId: actor.actorId,
          action: parsed.data.decisionAction,
          targetNodeIds: parsed.data.targetNodeIds,
          rationale: parsed.data.rationale,
        });
        updated = res.session;
        extra = { decision: res.decision };
        break;
      }
      case 'link_incident_triage': {
        updated = createIncidentTriageCollab({
          workItemId: id,
          tenantId: actor.tenantId,
          projectId: current.managed.graph.projectId,
          incidentCycleId: parsed.data.incidentCycleId,
          actorId: actor.actorId,
          totalBudgetCapCents: parsed.data.totalBudgetCapCents,
          checks: parsed.data.checks,
          allowedReadOnlyTools: parsed.data.allowedReadOnlyTools,
          escalatedToRole: parsed.data.escalatedToRole,
          escalationDecisionNote: parsed.data.escalationDecisionNote,
        });
        extra = {
          incidentReadiness: evaluateIncidentTriageReadiness(updated),
        };
        break;
      }
    }

    collabService.save(updated);
    runtime.saveWorkGraph(updated.managed, 'work.changed');

    const receipt = await prepareBranchSuccessReceipt({
      requestId,
      operationId,
      etagVersion: updated.managed.graph.graphRev,
      meta: buildDefaultMeta({
        workRev: updated.managed.graph.workRev,
        planRev: updated.managed.graph.planRev,
        graphRev: updated.managed.graph.graphRev,
        policyEpoch: updated.managed.policyEpoch,
        controlEpoch: updated.managed.controlEpoch,
        allowedActions: updated.planOnlyMode
          ? ['toggle_plan_only', 'arbitrate_post_revoke']
          : ['dispatch_next', 'insert_urgent', 'retry_missing'],
      }),
      data: {
        session: updated,
        ...extra,
      },
    });

    const body = JSON.parse(receipt.bodyText) as Record<string, unknown>;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: receipt.init.status,
      body,
      etagVersion: updated.managed.graph.graphRev,
      createdAt: new Date().toISOString(),
    });

    return new NextResponse(receipt.bodyText, receipt.init);
  } catch (err) {
    if (err instanceof SingleActiveSlotError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: err.message,
        requestId,
        operationId,
      });
    }
    if (err instanceof CollabS1Error) {
      const code =
        err.httpStatus === 403
          ? 'FORBIDDEN_ACTION'
          : err.httpStatus === 409
            ? 'CONFLICT_PARAMS_OR_INVALIDATED'
            : err.httpStatus === 412
              ? 'PRECONDITION_VERSION_MISMATCH'
              : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';
      return apiErrorResponse({
        status: err.httpStatus,
        code,
        message: err.message,
        requestId,
        operationId,
      });
    }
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
      message: err instanceof Error ? err.message : 'Branch collaboration error',
      requestId,
      operationId,
    });
  }
}
