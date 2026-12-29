import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema } from '@contracts/identity';
import {
  BusinessDateSchema,
  DailyDomainError,
  EveningItemOutcomeSchema,
  getDailyBriefService,
  SyntheticCalendarSlotSchema,
  SyntheticDailySourceItemSchema,
  SyntheticSourceStatusSchema,
  type DailyDecisionRecord,
  type EveningBriefRecord,
  type MorningBriefRecord,
  type MorningEveningDiffResult,
} from '@/domain/daily';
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

const MorningActionSchema = z.object({
  action: z.literal('morning_brief'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  timezone: z.string().min(3).max(64).optional(),
  triggerSource: z.enum(['manual_user_action', 'background_cron', 'auto_schedule']).default('manual_user_action'),
  manualOnly: z.boolean().default(true),
  autoScheduleEnabled: z.boolean().default(false),
  autoDispatchEnabled: z.boolean().default(false),
  syntheticFixtureOnly: z.boolean().default(true),
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  sources: z.array(SyntheticSourceStatusSchema).min(1),
  sourceItems: z.array(SyntheticDailySourceItemSchema),
  calendarSlots: z.array(SyntheticCalendarSlotSchema).optional(),
  yesterdayEveningBriefId: z.string().min(6).max(128).nullable().optional(),
  generatedAt: z.iso.datetime().optional(),
});

const EveningActionSchema = z.object({
  action: z.literal('evening_brief'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  timezone: z.string().min(3).max(64).optional(),
  triggerSource: z.enum(['manual_user_action', 'background_cron', 'auto_schedule']).default('manual_user_action'),
  manualOnly: z.boolean().default(true),
  autoScheduleEnabled: z.boolean().default(false),
  autoDispatchEnabled: z.boolean().default(false),
  syntheticFixtureOnly: z.boolean().default(true),
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  reportObservedAt: z.iso.datetime(),
  latestEveningDecisionAt: z.iso.datetime().nullable().optional(),
  itemOutcomes: z.array(EveningItemOutcomeSchema),
  generatedAt: z.iso.datetime().optional(),
});

const DecisionActionSchema = z.object({
  action: z.literal('daily_decision'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  expectedBriefVersion: z.number().int().positive(),
  currentBriefVersion: z.number().int().positive(),
  actionType: z.enum([
    'prioritize_now',
    'defer_to_tomorrow',
    'convert_signal_to_todo',
  ]),
  itemKey: z.string().min(2).max(128),
  sourceSignalKey: z.string().min(2).max(128).nullable().optional(),
  deferredUntilDate: BusinessDateSchema.nullable().optional(),
  reviewCheckpointAt: z.iso.datetime().nullable().optional(),
  syntheticFixtureOnly: z.boolean().default(true),
  decidedAt: z.iso.datetime().optional(),
});

const DiffActionSchema = z.object({
  action: z.literal('diff_carryover'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  manualFallbackOutcomes: z.array(EveningItemOutcomeSchema).optional(),
  syntheticFixtureOnly: z.literal(true),
  computedAt: z.iso.datetime().optional(),
});

const DailyPostSchema = z.discriminatedUnion('action', [
  MorningActionSchema,
  EveningActionSchema,
  DecisionActionSchema,
  DiffActionSchema,
]);

type DailyPostReceipt = {
  version: number;
  allowedActions: string[];
} & (
  | { status: 201; data: { morningBrief: MorningBriefRecord } }
  | { status: 201; data: { eveningBrief: EveningBriefRecord } }
  | { status: 200; data: { decision: DailyDecisionRecord } }
  | { status: 200; data: { diff: MorningEveningDiffResult } }
);

const JsonObjectSchema = z.record(z.string(), z.unknown());

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getDailyBriefService();
  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId') ?? 'prj_alpha';
  const businessDate =
    url.searchParams.get('businessDate') ??
    new Date().toISOString().slice(0, 10);

  const bundle = service.getBriefBundle({
    tenantId: actor.tenantId,
    projectId,
    businessDate,
  });

  return apiSuccessResponse({
    requestId,
    etagVersion: bundle.version,
    meta: buildDefaultMeta({
      workRev: bundle.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'manual_morning_brief',
        'manual_evening_brief',
        'manual_daily_decision',
        'manual_diff_carryover',
      ],
    }),
    data: {
      manualOnly: true,
      autoScheduleEnabled: false,
      autoDispatchEnabled: false,
      ...bundle,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getDailyBriefService();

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

  const parsed = DailyPostSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid synthetic daily brief payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  if (!operationId) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'operationId (body or x-operation-id header) is required',
      requestId,
    });
  }

  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `daily:${actor.tenantId}:${parsed.data.action}`;
  const paramsHash = computeCanonicalParamsHash(parsed.data);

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
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  const currentVersion = service.getTenantVersion(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${currentVersion}"`,
      requestId,
      operationId,
    });
  }

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(actor.tenantId, null);

  const finishReceipt = async ({ status, version, allowedActions, data }: DailyPostReceipt) => {
    const formatted = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: version,
      meta: buildDefaultMeta({ workRev: version, policyEpoch, controlEpoch, allowedActions }),
      data,
    });
    const serialized = await formatted.text();
    const body = JsonObjectSchema.parse(JSON.parse(serialized));

    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status,
      body,
      etagVersion: version,
      createdAt: new Date().toISOString(),
    });

    // The caller receives a fresh stream containing the formatted receipt.
    return new NextResponse(serialized, {
      status,
      statusText: formatted.statusText,
      headers: formatted.headers,
    });
  };

  try {
    if (parsed.data.action === 'morning_brief') {
      const { brief, version } = service.createOrRefreshMorningBrief({
        tenantId: actor.tenantId,
        projectId: parsed.data.projectId,
        businessDate: parsed.data.businessDate,
        timezone: parsed.data.timezone,
        triggeredByActorId: actor.actorId,
        triggerSource: parsed.data.triggerSource,
        manualOnly: parsed.data.manualOnly,
        autoScheduleEnabled: parsed.data.autoScheduleEnabled,
        autoDispatchEnabled: parsed.data.autoDispatchEnabled,
        syntheticFixtureOnly: parsed.data.syntheticFixtureOnly,
        policyEpoch,
        controlEpoch,
        windowStart: parsed.data.windowStart,
        windowEnd: parsed.data.windowEnd,
        sources: parsed.data.sources,
        sourceItems: parsed.data.sourceItems,
        calendarSlots: parsed.data.calendarSlots,
        yesterdayEveningBriefId: parsed.data.yesterdayEveningBriefId,
        generatedAt: parsed.data.generatedAt,
      });

      return await finishReceipt({
        status: 201,
        version,
        allowedActions: ['daily_decision', 'evening_brief'],
        data: { morningBrief: brief },
      });
    }

    if (parsed.data.action === 'evening_brief') {
      const { brief, version } = service.createEveningBrief({
        tenantId: actor.tenantId,
        projectId: parsed.data.projectId,
        businessDate: parsed.data.businessDate,
        timezone: parsed.data.timezone,
        triggeredByActorId: actor.actorId,
        triggerSource: parsed.data.triggerSource,
        manualOnly: parsed.data.manualOnly,
        autoScheduleEnabled: parsed.data.autoScheduleEnabled,
        autoDispatchEnabled: parsed.data.autoDispatchEnabled,
        syntheticFixtureOnly: parsed.data.syntheticFixtureOnly,
        policyEpoch,
        controlEpoch,
        windowStart: parsed.data.windowStart,
        windowEnd: parsed.data.windowEnd,
        reportObservedAt: parsed.data.reportObservedAt,
        latestEveningDecisionAt: parsed.data.latestEveningDecisionAt,
        itemOutcomes: parsed.data.itemOutcomes,
        generatedAt: parsed.data.generatedAt,
      });

      return await finishReceipt({
        status: 201,
        version,
        allowedActions: ['diff_carryover'],
        data: { eveningBrief: brief },
      });
    }

    if (parsed.data.action === 'daily_decision') {
      const { decision, version } = service.applyDecision({
        tenantId: actor.tenantId,
        projectId: parsed.data.projectId,
        businessDate: parsed.data.businessDate,
        actorId: actor.actorId,
        expectedBriefVersion: parsed.data.expectedBriefVersion,
        currentBriefVersion: parsed.data.currentBriefVersion,
        actionType: parsed.data.actionType,
        itemKey: parsed.data.itemKey,
        sourceSignalKey: parsed.data.sourceSignalKey,
        deferredUntilDate: parsed.data.deferredUntilDate,
        reviewCheckpointAt: parsed.data.reviewCheckpointAt,
        syntheticFixtureOnly: parsed.data.syntheticFixtureOnly,
        decidedAt: parsed.data.decidedAt,
      });

      return await finishReceipt({
        status: 200,
        version,
        allowedActions: ['evening_brief', 'diff_carryover'],
        data: { decision },
      });
    }

    const diff = service.computeDiff({
      tenantId: actor.tenantId,
      projectId: parsed.data.projectId,
      businessDate: parsed.data.businessDate,
      manualFallbackOutcomes: parsed.data.manualFallbackOutcomes,
      computedAt: parsed.data.computedAt,
    });

    return await finishReceipt({
      status: 200,
      version: currentVersion,
      allowedActions: ['carryover_to_next_morning'],
      data: { diff },
    });
  } catch (err) {
    if (err instanceof DailyDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 412
            ? 'PRECONDITION_VERSION_MISMATCH'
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
      message: err instanceof Error ? err.message : 'Daily brief operation failed',
      requestId,
      operationId,
    });
  }
}
