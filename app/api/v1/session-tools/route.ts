import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema } from '@contracts/identity';
import {
  getSessionEnhanceP2Engine,
  SessionEnhanceError,
} from '@/domain/conversations/session-enhance-p2';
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
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const BranchMessageInputSchema = z.object({
  messageId: z.string().min(2).max(128),
  turnIndex: z.number().int().nonnegative(),
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(4000),
  tokensUsed: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
});

const CompressionSourceMessageSchema = z.object({
  messageId: z.string().min(2).max(128),
  turnIndex: z.number().int().nonnegative(),
  role: z.enum(['user', 'assistant', 'system']),
  category: z.enum([
    'goal',
    'decision',
    'superseded',
    'prohibition',
    'todo',
    'discussion',
  ]),
  content: z.string().min(1).max(4000),
  supersededByMessageId: z.string().min(2).max(128).optional(),
  citations: z
    .array(
      z.object({
        citationId: z.string().min(2).max(128),
        title: z.string().min(1).max(240),
        contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .optional(),
  revoked: z.boolean().optional(),
  revokedResourceId: z.string().min(2).max(128).optional(),
  revokedAt: z.iso.datetime().optional(),
  revokedControlEpoch: z.number().int().positive().optional(),
});

const SessionToolsPostBodySchema = z.discriminatedUnion('action', [
  // US-083: Retain-tool handoff ledger
  z.object({
    action: z.literal('create_retain_tool_handoff'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    toActorId: z.string().min(2).max(128),
    originalToolName: z.string().min(1).max(120),
    externalTaskRef: z.string().min(1).max(200),
    statePayload: z.string().min(1).max(10000),
    kind: z
      .enum(['retain_tool_handoff', 'operator_takeover', 'workspace_migration'])
      .optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('attempt_workbench_execution'),
    operationId: z.string().min(6).max(128).optional(),
    handoffId: z.string().min(4).max(128),
    attemptedAction: z.string().min(1).max(200),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('verify_external_receipt_close'),
    operationId: z.string().min(6).max(128).optional(),
    handoffId: z.string().min(4).max(128),
    externalReceiptId: z.string().min(2).max(128),
    receiptPayload: z.string().min(1).max(10000),
    expectedDigestSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    completedAt: z.iso.datetime(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('return_to_original_tool'),
    operationId: z.string().min(6).max(128).optional(),
    handoffId: z.string().min(4).max(128),
    reason: z.string().min(1).max(500),
    now: z.iso.datetime().optional(),
  }),

  // US-084: One sentence -> three tasks preview & confirm
  z.object({
    action: z.literal('create_three_task_preview'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    conversationId: z.string().min(4).max(128),
    sourceSentence: z.string().min(1).max(1000),
    customCards: z
      .array(
        z.object({
          title: z.string().min(1).max(240),
          disposition: z.enum(['work_item', 'draft']),
          recommendedBotId: z.string().min(2).max(128),
          description: z.string().min(1).max(500),
        }),
      )
      .optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('edit_preview_card'),
    operationId: z.string().min(6).max(128).optional(),
    previewBatchId: z.string().min(4).max(128),
    previewId: z.string().min(3).max(128),
    title: z.string().min(1).max(240).optional(),
    disposition: z.enum(['work_item', 'draft']).optional(),
    recommendedBotId: z.string().min(2).max(128).optional(),
    description: z.string().min(1).max(500).optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('confirm_preview_conversion'),
    operationId: z.string().min(6).max(128).optional(),
    previewBatchId: z.string().min(4).max(128),
    explicitConfirmed: z.boolean(),
    now: z.iso.datetime().optional(),
  }),

  // US-085: Off-screen changes diff summary
  z.object({
    action: z.literal('record_off_screen_event'),
    operationId: z.string().min(6).max(128).optional(),
    conversationId: z.string().min(4).max(128),
    itemKey: z.string().min(1).max(128),
    itemTitle: z.string().min(1).max(240),
    previousVersion: z.number().int().nonnegative(),
    newVersion: z.number().int().nonnegative(),
    changedField: z.string().min(1).max(128),
    changeDescription: z.string().min(1).max(1000),
    nextAction: z.string().min(1).max(300),
    messageId: z.string().min(2).max(128),
    turnIndex: z.number().int().positive(),
    requiresUserReply: z.boolean().optional(),
    revoked: z.boolean().optional(),
    occurredAt: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('compute_off_screen_diff'),
    operationId: z.string().min(6).max(128).optional(),
    conversationId: z.string().min(4).max(128),
    beforeTurnCount: z.number().int().nonnegative(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('sync_diff_read'),
    operationId: z.string().min(6).max(128).optional(),
    diffId: z.string().min(4).max(128),
    deviceId: z.string().min(2).max(128),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('answer_pending_question'),
    operationId: z.string().min(6).max(128).optional(),
    diffId: z.string().min(4).max(128),
    questionId: z.string().min(2).max(128),
    answerText: z.string().min(1).max(2000),
    now: z.iso.datetime().optional(),
  }),

  // US-086: Unsent draft isolation & cross-bot verification
  z.object({
    action: z.literal('save_local_draft'),
    operationId: z.string().min(6).max(128).optional(),
    botId: z.string().min(2).max(128),
    deviceId: z.string().min(2).max(128),
    conversationId: z.string().min(4).max(128),
    draftText: z.string().max(10000),
    referencedCitationIds: z.array(z.string().min(1).max(128)).optional(),
    attachedImageIds: z.array(z.string().min(1).max(128)).optional(),
    preSelectedModelId: z.string().min(2).max(128),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('run_cross_bot_verification'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    primaryBotId: z.string().min(3).max(128),
    verifierBotId: z.string().min(3).max(128),
    primaryPermissions: z.array(z.string().min(1).max(128)),
    verifierPermissions: z.array(z.string().min(1).max(128)),
    requestedVerifierPermissions: z.array(z.string().min(1).max(128)).optional(),
    sourceArtifactContent: z.string().min(1).max(20000),
    verdict: z.enum(['consistent', 'conflict_detected', 'insufficient_evidence']),
    findings: z.array(z.string().min(1).max(500)),
    now: z.iso.datetime().optional(),
  }),

  // US-087: Long conversation compression
  z.object({
    action: z.literal('compress_conversation'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    sourceConversationId: z.string().min(4).max(128),
    messages: z.array(CompressionSourceMessageSchema).min(1),
    maxSummaryTokenBudget: z.number().int().positive().optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('continue_compressed'),
    operationId: z.string().min(6).max(128).optional(),
    compressionOperationId: z.string().min(4).max(128),
    prompt: z.string().min(1).max(2000),
    now: z.iso.datetime().optional(),
  }),

  // US-088: Fork exploratory branch
  z.object({
    action: z.literal('fork_branch'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    mainConversationId: z.string().min(4).max(128),
    mainMessages: z.array(BranchMessageInputSchema).min(1),
    forkFromMessageId: z.string().min(2).max(128),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('append_branch_message'),
    operationId: z.string().min(6).max(128).optional(),
    forkOperationId: z.string().min(4).max(128),
    role: z.enum(['user', 'assistant']),
    content: z.string().min(1).max(4000),
    tokensUsed: z.number().int().nonnegative(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('adopt_branch_diff'),
    operationId: z.string().min(6).max(128).optional(),
    forkOperationId: z.string().min(4).max(128),
    selectedMessageIds: z.array(z.string().min(2).max(128)),
    diffSummary: z.string().min(1).max(1000),
    applicabilityConditions: z.string().min(1).max(500),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('rollback_main_version'),
    operationId: z.string().min(6).max(128).optional(),
    forkOperationId: z.string().min(4).max(128),
    targetVersion: z.number().int().positive(),
    now: z.iso.datetime().optional(),
  }),
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const engine = getSessionEnhanceP2Engine();
  const url = new URL(request.url);
  const queryKind = url.searchParams.get('kind')?.trim();

  if (queryKind === 'local_draft') {
    const botId = url.searchParams.get('botId')?.trim() ?? '';
    const deviceId = url.searchParams.get('deviceId')?.trim() ?? '';
    const conversationId = url.searchParams.get('conversationId')?.trim() ?? '';
    const draft = engine.getLocalUnsentDraft({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      botId,
      deviceId,
      conversationId,
    });
    return apiSuccessResponse({
      requestId,
      etagVersion: engine.getTenantVersion(actor.tenantId),
      meta: buildDefaultMeta({
        workRev: engine.getTenantVersion(actor.tenantId),
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['save_local_draft', 'run_cross_bot_verification'],
      }),
      data: {
        draft,
        inferenceCallsExecuted: 0,
      },
    });
  }

  const snapshot = engine.getTenantSnapshot(actor.tenantId);
  return apiSuccessResponse({
    requestId,
    etagVersion: snapshot.version,
    meta: buildDefaultMeta({
      workRev: snapshot.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'create_retain_tool_handoff',
        'create_three_task_preview',
        'compute_off_screen_diff',
        'run_cross_bot_verification',
        'compress_conversation',
        'fork_branch',
      ],
    }),
    data: snapshot,
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const engine = getSessionEnhanceP2Engine();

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

  const parsed = SessionToolsPostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid session-tools payload',
      requestId,
    });
  }

  const data = parsed.data;
  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for session-tools mutation requests',
      operationId,
    );
  }

  if ('projectId' in data && !runtime.policy.canAccessProject(actor, data.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const scope = `session-tools:${actor.tenantId}:${data.action}:post`;
  const paramsHash = computeCanonicalParamsHash(data);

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
        'x-request-id': requestId,
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  const currentVersion = engine.getTenantVersion(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${currentVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${currentVersion}"`,
      requestId,
      operationId,
    });
  }

  try {
    let status: 200 | 201 = 200;
    let nextVersion = currentVersion;
    let payloadData: Record<string, unknown>;

    switch (data.action) {
      case 'create_retain_tool_handoff': {
        status = 201;
        const res = engine.createRetainToolHandoff({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          fromActorId: actor.actorId,
          toActorId: data.toActorId,
          originalToolName: data.originalToolName,
          externalTaskRef: data.externalTaskRef,
          statePayload: data.statePayload,
          kind: data.kind,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { handoff: res.record };
        break;
      }
      case 'attempt_workbench_execution': {
        const res = engine.attemptWorkbenchExecution({
          tenantId: actor.tenantId,
          handoffId: data.handoffId,
          actorId: actor.actorId,
          attemptedAction: data.attemptedAction,
          now: data.now,
        });
        payloadData = { executionGuard: res };
        break;
      }
      case 'verify_external_receipt_close': {
        const res = engine.verifyExternalReceiptAndClose({
          tenantId: actor.tenantId,
          handoffId: data.handoffId,
          verifierActorId: actor.actorId,
          externalReceiptId: data.externalReceiptId,
          receiptPayload: data.receiptPayload,
          expectedDigestSha256: data.expectedDigestSha256,
          completedAt: data.completedAt,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { handoff: res.record };
        break;
      }
      case 'return_to_original_tool': {
        const res = engine.returnToOriginalTool({
          tenantId: actor.tenantId,
          handoffId: data.handoffId,
          actorId: actor.actorId,
          reason: data.reason,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { handoff: res.record };
        break;
      }
      case 'create_three_task_preview': {
        status = 201;
        const res = engine.createThreeTaskPreview({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          conversationId: data.conversationId,
          actorId: actor.actorId,
          sourceSentence: data.sourceSentence,
          customCards: data.customCards,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { previewBatch: res.batch };
        break;
      }
      case 'edit_preview_card': {
        const res = engine.editPreviewCard({
          tenantId: actor.tenantId,
          previewBatchId: data.previewBatchId,
          previewId: data.previewId,
          title: data.title,
          disposition: data.disposition,
          recommendedBotId: data.recommendedBotId,
          description: data.description,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { previewBatch: res.batch };
        break;
      }
      case 'confirm_preview_conversion': {
        const res = engine.confirmPreviewConversion({
          tenantId: actor.tenantId,
          previewBatchId: data.previewBatchId,
          actorId: actor.actorId,
          explicitConfirmed: data.explicitConfirmed,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { previewBatch: res.batch };
        break;
      }
      case 'record_off_screen_event': {
        status = 201;
        const res = engine.recordOffScreenEvent({
          tenantId: actor.tenantId,
          conversationId: data.conversationId,
          itemKey: data.itemKey,
          itemTitle: data.itemTitle,
          previousVersion: data.previousVersion,
          newVersion: data.newVersion,
          changedField: data.changedField,
          changeDescription: data.changeDescription,
          nextAction: data.nextAction,
          messageId: data.messageId,
          turnIndex: data.turnIndex,
          requiresUserReply: data.requiresUserReply,
          revoked: data.revoked,
          occurredAt: data.occurredAt,
        });
        nextVersion = res.version;
        payloadData = { event: res.event };
        break;
      }
      case 'compute_off_screen_diff': {
        const res = engine.computeOffScreenDiff({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          conversationId: data.conversationId,
          beforeTurnCount: data.beforeTurnCount,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { diff: res.diff };
        break;
      }
      case 'sync_diff_read': {
        const res = engine.syncOffScreenDiffRead({
          tenantId: actor.tenantId,
          diffId: data.diffId,
          deviceId: data.deviceId,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { diff: res.diff };
        break;
      }
      case 'answer_pending_question': {
        const res = engine.answerPendingQuestion({
          tenantId: actor.tenantId,
          diffId: data.diffId,
          questionId: data.questionId,
          answerText: data.answerText,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { diff: res.diff };
        break;
      }
      case 'save_local_draft': {
        const res = engine.saveLocalUnsentDraft({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          botId: data.botId,
          deviceId: data.deviceId,
          conversationId: data.conversationId,
          draftText: data.draftText,
          referencedCitationIds: data.referencedCitationIds,
          attachedImageIds: data.attachedImageIds,
          preSelectedModelId: data.preSelectedModelId,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { draft: res.draft };
        break;
      }
      case 'run_cross_bot_verification': {
        status = 201;
        const res = engine.runCrossBotVerification({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          actorId: actor.actorId,
          primaryBotId: data.primaryBotId,
          verifierBotId: data.verifierBotId,
          primaryPermissions: data.primaryPermissions,
          verifierPermissions: data.verifierPermissions,
          requestedVerifierPermissions: data.requestedVerifierPermissions,
          sourceArtifactContent: data.sourceArtifactContent,
          verdict: data.verdict,
          findings: data.findings,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { verification: res.record };
        break;
      }
      case 'compress_conversation': {
        status = 201;
        const res = engine.compressConversation({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          actorId: actor.actorId,
          sourceConversationId: data.sourceConversationId,
          messages: data.messages,
          maxSummaryTokenBudget: data.maxSummaryTokenBudget,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { compression: res.record };
        break;
      }
      case 'continue_compressed': {
        const res = engine.continueCompressedConversation({
          tenantId: actor.tenantId,
          operationId: data.compressionOperationId,
          prompt: data.prompt,
          now: data.now,
        });
        payloadData = { continuation: res };
        break;
      }
      case 'fork_branch': {
        status = 201;
        const res = engine.forkConversationBranch({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          actorId: actor.actorId,
          mainConversationId: data.mainConversationId,
          mainMessages: data.mainMessages,
          forkFromMessageId: data.forkFromMessageId,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { forkWorkspace: res.workspace };
        break;
      }
      case 'append_branch_message': {
        const res = engine.appendBranchMessage({
          tenantId: actor.tenantId,
          operationId: data.forkOperationId,
          role: data.role,
          content: data.content,
          tokensUsed: data.tokensUsed,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = {
          forkWorkspace: res.workspace,
          message: res.message,
        };
        break;
      }
      case 'adopt_branch_diff': {
        const res = engine.adoptBranchDiffToMain({
          tenantId: actor.tenantId,
          operationId: data.forkOperationId,
          actorId: actor.actorId,
          selectedMessageIds: data.selectedMessageIds,
          diffSummary: data.diffSummary,
          applicabilityConditions: data.applicabilityConditions,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = {
          forkWorkspace: res.workspace,
          newMainVersion: res.newMainVersion,
        };
        break;
      }
      case 'rollback_main_version': {
        const res = engine.rollbackMainThreadVersion({
          tenantId: actor.tenantId,
          operationId: data.forkOperationId,
          targetVersion: data.targetVersion,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = {
          forkWorkspace: res.workspace,
          activeSnapshot: res.activeSnapshot,
        };
        break;
      }
    }

    const response = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        workRev: nextVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['session_tools_continue'],
      }),
      data: payloadData,
    });

    const clonedBody = (await response.clone().json()) as Record<string, unknown>;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status,
      body: clonedBody,
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof SessionEnhanceError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : err.httpStatus === 409
              ? 'CONFLICT_PARAMS_OR_INVALIDATED'
              : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Session tool action failed',
      requestId,
      operationId,
    });
  }
}
