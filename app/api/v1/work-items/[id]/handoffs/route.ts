import { z } from 'zod';
import { HandoffTargetSchema } from '@contracts/handoff-r0';
import { Sha256HexSchema } from '@contracts/identity';
import { ConversationDomainError, sha256Hex } from '@/domain/conversations';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  extractIdempotencyKey,
  getRuntimeState,
  idempotencyKeyRequiredResponse,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const CreateHandoffBodySchema = z.object({
  action: z.literal('create').optional(),
  handoffGroupId: z.string().min(6).max(128),
  sourceThreadId: z.string().min(4).max(128),
  sourceVersion: z.number().int().positive().optional(),
  approvalVersion: z.number().int().positive().optional(),
  sharedExcerptDigest: Sha256HexSchema.optional(),
  sharedExcerptText: z.string().min(1).max(4000).optional(),
  targets: z.array(HandoffTargetSchema).min(1).max(2),
});

const ReplyHandoffBodySchema = z.object({
  action: z.literal('reply'),
  handoffId: z.string().min(6).max(128),
  gateId: z.string().min(3).max(64),
  targetThreadId: z.string().min(4).max(128),
  returnedForSourceVersion: z.number().int().positive(),
  returnPayloadDigest: Sha256HexSchema,
  returnLocation: z.string().min(3).max(200),
});

const MirrorHandoffBodySchema = z.object({
  action: z.literal('mirror'),
  handoffGroupId: z.string().min(6).max(128),
  sourceSystem: z.enum(['opcorbit_native', 'orca', 'agy', 'codex', 'grok_bot']),
  officialReceiptId: z.string().min(4).max(128).nullable().optional(),
  dedupeKey: z.string().min(6).max(160),
  requestCountVerified: z.number().int().nonnegative().nullable().optional(),
  costCentsVerified: z.number().int().nonnegative().nullable().optional(),
});

const HandoffPostBodySchema = z.union([
  ReplyHandoffBodySchema,
  MirrorHandoffBodySchema,
  CreateHandoffBodySchema,
]);

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const managed = runtime.getAuthorizedWorkGraph(actor, id);

  if (!managed) {
    return uniformNotFoundResponse(requestId);
  }

  const handoffs = runtime.conversations.listHandoffsForWorkItem(
    actor.tenantId,
    id,
  );

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      workRev: managed.graph.workRev,
      planRev: managed.graph.planRev,
      graphRev: managed.graph.graphRev,
      policyEpoch: managed.policyEpoch,
      controlEpoch: managed.controlEpoch,
      allowedActions: ['create_handoff_r0', 'record_handoff_reply'],
    }),
    data: {
      workItemId: id,
      handoffs,
      count: handoffs.length,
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

  const { id } = await context.params;
  const { actor } = auth.context;
  const managed = runtime.getAuthorizedWorkGraph(actor, id);

  if (!managed) {
    return uniformNotFoundResponse(requestId);
  }

  // P1 Dual-Lock: Mandatory Idempotency-Key (400) & If-Match (412) on handoff mutations
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const ifMatchParsed = parseIfMatchVersion(request.headers.get('if-match'));
  if (
    ifMatchParsed.state !== 'valid' ||
    ifMatchParsed.version !== managed.graph.graphRev
  ) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match header must match current graphRev ("v${managed.graph.graphRev}")`,
      requestId,
    });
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

  const parsed = HandoffPostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid R0 handoff payload',
      requestId,
    });
  }

  try {
    if (parsed.data.action === 'reply') {
      const replyResult = runtime.conversations.recordHandoffReply({
        tenantId: actor.tenantId,
        handoffId: parsed.data.handoffId,
        gateId: parsed.data.gateId,
        targetThreadId: parsed.data.targetThreadId,
        returnedForSourceVersion: parsed.data.returnedForSourceVersion,
        returnPayloadDigest: parsed.data.returnPayloadDigest,
        returnLocation: parsed.data.returnLocation,
        acceptedByActorId: actor.actorId,
      });

      return apiSuccessResponse({
        requestId,
        meta: buildDefaultMeta({
          workRev: managed.graph.workRev,
          planRev: managed.graph.planRev,
          graphRev: managed.graph.graphRev,
          policyEpoch: managed.policyEpoch,
          controlEpoch: managed.controlEpoch,
          allowedActions: ['view_handoff_receipt'],
        }),
        data: {
          handoff: replyResult.record,
          handoffReturn: replyResult.handoffReturn,
        },
      });
    }

    if (parsed.data.action === 'mirror') {
      const mirrored = runtime.conversations.registerSourceMirror({
        tenantId: actor.tenantId,
        handoffGroupId: parsed.data.handoffGroupId,
        sourceSystem: parsed.data.sourceSystem,
        officialReceiptId: parsed.data.officialReceiptId ?? null,
        dedupeKey: parsed.data.dedupeKey,
        requestCountVerified: parsed.data.requestCountVerified ?? null,
        costCentsVerified: parsed.data.costCentsVerified ?? null,
      });

      return apiSuccessResponse({
        requestId,
        meta: buildDefaultMeta({
          workRev: managed.graph.workRev,
          planRev: managed.graph.planRev,
          graphRev: managed.graph.graphRev,
          policyEpoch: managed.policyEpoch,
          controlEpoch: managed.controlEpoch,
          allowedActions: ['view_handoff_receipt'],
        }),
        data: {
          handoff: mirrored,
        },
      });
    }

    const selectionDigest =
      parsed.data.sharedExcerptDigest ??
      sha256Hex(parsed.data.sharedExcerptText ?? `${id}:${parsed.data.sourceThreadId}`);

    const created = runtime.conversations.createHandoffR0({
      handoffGroupId: parsed.data.handoffGroupId,
      tenantId: actor.tenantId,
      projectId: managed.graph.projectId,
      workItemId: id,
      sourceThreadId: parsed.data.sourceThreadId,
      sourceVersion: parsed.data.sourceVersion ?? managed.graph.workRev,
      approvalVersion: parsed.data.approvalVersion ?? managed.graph.workRev,
      policyEpoch: managed.policyEpoch,
      sharedExcerptDigest: selectionDigest,
      requestedByActorId: actor.actorId,
      targets: parsed.data.targets,
      createdAt: new Date().toISOString(),
    });

    return apiSuccessResponse({
      status: 201,
      requestId,
      meta: buildDefaultMeta({
        workRev: managed.graph.workRev,
        planRev: managed.graph.planRev,
        graphRev: managed.graph.graphRev,
        policyEpoch: managed.policyEpoch,
        controlEpoch: managed.controlEpoch,
        allowedActions: ['record_handoff_reply', 'register_source_mirror'],
      }),
      data: {
        handoff: created,
      },
    });
  } catch (err) {
    if (err instanceof ConversationDomainError) {
      if (err.code === 'HANDOFF_NOT_FOUND') {
        return uniformNotFoundResponse(requestId);
      }
      if (err.code === 'HANDOFF_GROUP_EXISTS') {
        return apiErrorResponse({
          status: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message: err.message,
          requestId,
        });
      }
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Failed to process R0 handoff',
      requestId,
    });
  }
}
