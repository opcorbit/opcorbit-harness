import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ActorIdSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  TenantIdSchema,
} from '@contracts/identity';
import {
  PersonalAutomationRuleSchema,
  type PersonalAutomationRule,
} from '@contracts/specialized-w4';

// ---------------------------------------------------------------------------
// US-158 (D3a): Personal Automation Draft / Preview / Activate Separation
// Strictly restricted to `internal_todo_only` — ZERO external messages,
// external emails, payments, or autonomous model inference actions.
// ---------------------------------------------------------------------------

export const PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND =
  'internal_todo_only' as const;

export const PersonalAutomationLifecycleStageSchema = z.enum([
  'draft_saved',
  'dry_run_previewed',
  'activated',
  'paused',
]);

export type PersonalAutomationLifecycleStage = z.infer<
  typeof PersonalAutomationLifecycleStageSchema
>;

export type PersonalAutomationErrorCode =
  | 'EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN'
  | 'PREVIEW_REQUIRED_BEFORE_ACTIVATION'
  | 'PREVIEW_STALE_REPREVIEW_REQUIRED'
  | 'OWNER_CONFIRMATION_REQUIRED'
  | 'INVALID_TIMEZONE'
  | 'INVALID_QUIET_HOURS'
  | 'INVALID_EXPIRATION'
  | 'INVALID_MAX_RUNS'
  | 'INVALID_SCHEDULE_CADENCE'
  | 'INVALID_STAGE_TRANSITION'
  | 'MUST_PAUSE_BEFORE_EDITING'
  | 'AUTOMATION_NOT_FOUND'
  | 'VERSION_MISMATCH';

export class PersonalAutomationError extends Error {
  readonly code: PersonalAutomationErrorCode;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: PersonalAutomationErrorCode,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'PersonalAutomationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const HH_MM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const QuietHoursSchema = z
  .object({
    start: z
      .string()
      .regex(HH_MM_REGEX, 'quietHours.start must be in HH:MM (00:00-23:59) format'),
    end: z
      .string()
      .regex(HH_MM_REGEX, 'quietHours.end must be in HH:MM (00:00-23:59) format'),
  })
  .superRefine((val, ctx) => {
    if (val.start === val.end) {
      ctx.addIssue({
        code: 'custom',
        path: ['end'],
        message: 'quietHours.start and quietHours.end cannot be identical',
      });
    }
  });

export type QuietHoursWindow = z.infer<typeof QuietHoursSchema>;

export const AutomationCadenceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('daily'),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  z.object({
    kind: z.literal('weekly'),
    weekdays: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .max(7),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  z.object({
    kind: z.literal('interval_minutes'),
    intervalMinutes: z.number().int().min(15).max(1440),
  }),
]);

export type AutomationCadence = z.infer<typeof AutomationCadenceSchema>;

export const InternalTodoTemplateSchema = z
  .object({
    title: z.string().min(1).max(200),
    checklist: z.array(z.string().min(1).max(200)).max(20).default([]),
    priority: z.enum(['low', 'normal', 'high']).default('normal'),
    notes: z.string().max(1000).default(''),
  })
  .strict();

export type InternalTodoTemplate = z.infer<typeof InternalTodoTemplateSchema>;

export interface SchedulePreviewOccurrence {
  runIndex: number;
  utcIso: string;
  localWallClock: string;
  timezone: string;
  actionKind: typeof PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND;
  todoTitle: string;
}

export interface SkippedQuietHourOccurrence {
  utcIso: string;
  localWallClock: string;
  reason: 'QUIET_HOURS_SUPPRESSED';
}

export interface DryRunSchedulePreview {
  previewId: string;
  previewDigest: string;
  generatedAt: string;
  timezone: string;
  quietHours: QuietHoursWindow;
  expiresAt: string;
  maxRuns: number;
  remainingRunBudget: number;
  plannedOccurrences: SchedulePreviewOccurrence[];
  skippedQuietHours: SkippedQuietHourOccurrence[];
  cappedByMaxRuns: boolean;
  stoppedByExpiration: boolean;
  sideEffectsExecuted: 0;
  todosCreated: 0;
  externalCallsAttempted: 0;
  modelInferencesAttempted: 0;
  summary: string;
}

export interface InternalTodoExecutionRecord {
  todoId: string;
  automationId: string;
  tenantId: string;
  projectId: string;
  ownerActorId: string;
  runIndex: number;
  title: string;
  checklist: string[];
  priority: 'low' | 'normal' | 'high';
  actionKind: typeof PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND;
  externalCalls: 0;
  modelInferences: 0;
  scheduledForUtc: string;
  localWallClock: string;
  createdAt: string;
}

export type PersonalAutomationAuditEventType =
  | 'draft_saved'
  | 'draft_updated'
  | 'dry_run_previewed'
  | 'activated'
  | 'paused'
  | 'tick_executed_internal_todo'
  | 'tick_skipped_quiet_hours'
  | 'tick_halted_paused'
  | 'tick_halted_not_active'
  | 'tick_halted_expired'
  | 'tick_halted_max_runs'
  | 'forbidden_action_rejected';

export interface PersonalAutomationAuditEntry {
  auditId: string;
  eventType: PersonalAutomationAuditEventType;
  actorId: string;
  occurredAt: string;
  version: number;
  stageAfter: PersonalAutomationLifecycleStage;
  detail: string;
}

export interface PersonalAutomationRecord {
  automationId: string;
  tenantId: string;
  projectId: string;
  ownerActorId: string;
  title: string;
  lifecycleStage: PersonalAutomationLifecycleStage;
  version: number;
  targetActionKind: typeof PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND;
  externalSendBlocked: true;
  autonomousInferenceBlocked: true;
  cadence: AutomationCadence;
  triggerSpec: string;
  timezone: string;
  quietHours: QuietHoursWindow;
  expiresAt: string;
  maxRuns: number;
  runsExecuted: number;
  todoTemplate: InternalTodoTemplate;
  previewSummary: string | null;
  previewDigest: string | null;
  previewedAt: string | null;
  lastPreview: DryRunSchedulePreview | null;
  activatedAt: string | null;
  activatedBy: string | null;
  pausedAt: string | null;
  pausedBy: string | null;
  pauseReason: string | null;
  createdTodos: InternalTodoExecutionRecord[];
  auditTrail: PersonalAutomationAuditEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveAutomationDraftInput {
  automationId?: string;
  tenantId: string;
  projectId: string;
  ownerActorId: string;
  title: string;
  targetActionKind?: string;
  externalSendBlocked?: boolean;
  cadence: AutomationCadence;
  timezone?: string;
  quietHours?: QuietHoursWindow;
  expiresAt?: string;
  maxRuns?: number;
  todoTemplate: {
    title: string;
    checklist?: string[];
    priority?: 'low' | 'normal' | 'high';
    notes?: string;
  };
  extraActionDirectives?: Record<string, unknown>;
  nowIso?: string;
}

export interface UpdateAutomationDraftInput {
  title?: string;
  targetActionKind?: string;
  externalSendBlocked?: boolean;
  cadence?: AutomationCadence;
  timezone?: string;
  quietHours?: QuietHoursWindow;
  expiresAt?: string;
  maxRuns?: number;
  todoTemplate?: {
    title: string;
    checklist?: string[];
    priority?: 'low' | 'normal' | 'high';
    notes?: string;
  };
  extraActionDirectives?: Record<string, unknown>;
  expectedVersion?: number;
  nowIso?: string;
}

export interface DryRunPreviewInput {
  fromIso?: string;
  maxPreviewCount?: number;
  expectedVersion?: number;
  nowIso?: string;
}

export interface ActivateAutomationInput {
  activatedBy: string;
  ownerConfirmation: boolean;
  targetActionKind: string;
  externalSendBlocked?: boolean;
  timezone: string;
  quietHours: QuietHoursWindow;
  expiresAt: string;
  maxRuns: number;
  expectedPreviewDigest?: string;
  expectedVersion?: number;
  extraActionDirectives?: Record<string, unknown>;
  nowIso?: string;
}

export interface PauseAutomationInput {
  pausedBy: string;
  reason?: string;
  expectedVersion?: number;
  nowIso?: string;
}

export interface EvaluateScheduleTickResult {
  executed: boolean;
  haltReason:
    | null
    | 'DRAFT_NEVER_EXECUTES'
    | 'AUTOMATION_NOT_ACTIVE'
    | 'AUTOMATION_PAUSED'
    | 'AUTOMATION_EXPIRED'
    | 'DUPLICATE_SCHEDULE_TICK'
    | 'MAX_RUNS_REACHED'
    | 'SKIPPED_QUIET_HOURS';
  todo: InternalTodoExecutionRecord | null;
  automation: PersonalAutomationRecord;
}

// ---------------------------------------------------------------------------
// Hard Guardrail Validators
// ---------------------------------------------------------------------------

const FORBIDDEN_DIRECTIVE_PATTERNS: readonly RegExp[] = [
  /\b(external[_-]?send|send[_-]?external|send[_-]?email|send[_-]?mail|send[_-]?sms|send[_-]?message|wechat[_-]?send|feishu[_-]?send|webhook|http[_-]?post)\b/i,
  /\b(payment|pay[_-]?invoice|transfer[_-]?funds|wire[_-]?transfer|charge[_-]?card|refund|billing[_-]?charge)\b/i,
  /\b(autonomous[_-]?inference|model[_-]?inference|llm[_-]?call|invoke[_-]?model|run[_-]?agent|auto[_-]?reply|prompt[_-]?execute)\b/i,
];

const FORBIDDEN_DIRECTIVE_KEYS = new Set([
  'externalSend',
  'external_send',
  'sendEmail',
  'send_email',
  'sendMessage',
  'send_message',
  'emailTo',
  'email_to',
  'recipientEmail',
  'webhookUrl',
  'webhook_url',
  'paymentAmount',
  'payment_amount',
  'paymentChannel',
  'invokeModel',
  'invoke_model',
  'modelId',
  'model_id',
  'autonomousInference',
  'autonomous_inference',
  'prompt',
]);

/**
 * Strictly enforces that ONLY `internal_todo_only` actions are permitted.
 * Rejects external messages, external emails, payments, or autonomous model
 * inference actions with `EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN`.
 */
export function assertInternalTodoOnlyAction(params: {
  targetActionKind?: unknown;
  externalSendBlocked?: unknown;
  extraActionDirectives?: Record<string, unknown>;
}): asserts params is {
  targetActionKind: typeof PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND;
  externalSendBlocked?: true;
  extraActionDirectives?: Record<string, unknown>;
} {
  const kind = params.targetActionKind;
  if (kind !== PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND) {
    throw new PersonalAutomationError(
      'EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN',
      `Action kind "${String(kind ?? 'missing')}" is forbidden; personal automation is strictly restricted to "${PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND}" (external messages, external emails, payments, and autonomous model inference are forbidden).`,
      403,
    );
  }

  if (params.externalSendBlocked === false) {
    throw new PersonalAutomationError(
      'EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN',
      'externalSendBlocked cannot be disabled; external sending is permanently forbidden for personal automations.',
      403,
    );
  }

  if (params.extraActionDirectives) {
    for (const [key, value] of Object.entries(params.extraActionDirectives)) {
      if (FORBIDDEN_DIRECTIVE_KEYS.has(key) && value !== undefined && value !== false && value !== null) {
        throw new PersonalAutomationError(
          'EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN',
          `Directive "${key}" is forbidden; personal automation is strictly restricted to internal_todo_only.`,
          403,
        );
      }
      if (typeof value === 'string') {
        for (const pattern of FORBIDDEN_DIRECTIVE_PATTERNS) {
          if (pattern.test(value)) {
            throw new PersonalAutomationError(
              'EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN',
              `Directive "${key}" contains forbidden external/payment/inference trigger "${value}".`,
              403,
            );
          }
        }
      }
    }
  }
}

export function assertValidTimezone(timezone: string): string {
  const trimmed = timezone.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    throw new PersonalAutomationError(
      'INVALID_TIMEZONE',
      'Timezone must be a non-empty IANA timezone identifier (e.g. Asia/Shanghai).',
      422,
    );
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date(0));
    return trimmed;
  } catch {
    throw new PersonalAutomationError(
      'INVALID_TIMEZONE',
      `Unsupported IANA timezone "${trimmed}".`,
      422,
    );
  }
}

export function parseTimeToMinutes(hhmm: string): number {
  const match = HH_MM_REGEX.exec(hhmm);
  if (!match || !match[1] || !match[2]) {
    throw new PersonalAutomationError(
      'INVALID_QUIET_HOURS',
      `Invalid HH:MM time "${hhmm}".`,
      422,
    );
  }
  return Number.parseInt(match[1], 10) * 60 + Number.parseInt(match[2], 10);
}

export function assertValidQuietHours(quietHours: QuietHoursWindow): QuietHoursWindow {
  const parsed = QuietHoursSchema.safeParse(quietHours);
  if (!parsed.success) {
    throw new PersonalAutomationError(
      'INVALID_QUIET_HOURS',
      parsed.error.issues[0]?.message ?? 'Invalid quiet hours window.',
      422,
    );
  }
  return parsed.data;
}

export function assertValidMaxRuns(maxRuns: number): number {
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1 || maxRuns > 1000) {
    throw new PersonalAutomationError(
      'INVALID_MAX_RUNS',
      'maxRuns must be an integer between 1 and 1000.',
      422,
    );
  }
  return maxRuns;
}

export function assertValidExpiration(expiresAt: string, nowIso: string): string {
  const parsedIso = IsoTimestampSchema.safeParse(expiresAt);
  if (!parsedIso.success) {
    throw new PersonalAutomationError(
      'INVALID_EXPIRATION',
      'expiresAt must be a valid ISO-8601 timestamp.',
      422,
    );
  }
  const expMs = Date.parse(expiresAt);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(expMs) || expMs <= nowMs) {
    throw new PersonalAutomationError(
      'INVALID_EXPIRATION',
      'expiresAt must be strictly in the future.',
      422,
    );
  }
  return expiresAt;
}

export function formatTriggerSpec(cadence: AutomationCadence): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  if (cadence.kind === 'daily') {
    return `daily@${pad(cadence.hour)}:${pad(cadence.minute)}`;
  }
  if (cadence.kind === 'weekly') {
    const days = [...new Set(cadence.weekdays)].sort((a, b) => a - b).join(',');
    return `weekly[${days}]@${pad(cadence.hour)}:${pad(cadence.minute)}`;
  }
  return `every_${cadence.intervalMinutes}_minutes`;
}

// ---------------------------------------------------------------------------
// Timezone-Aware Local Wall-Clock & Quiet Hours Helpers
// ---------------------------------------------------------------------------

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sun .. 6 = Sat
  localWallClock: string;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getZonedParts(date: Date, timezone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(date);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let weekday = 0;

  for (const part of parts) {
    if (part.type === 'year') year = Number.parseInt(part.value, 10);
    else if (part.type === 'month') month = Number.parseInt(part.value, 10);
    else if (part.type === 'day') day = Number.parseInt(part.value, 10);
    else if (part.type === 'hour') hour = Number.parseInt(part.value, 10) % 24;
    else if (part.type === 'minute') minute = Number.parseInt(part.value, 10);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0;
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  const localWallClock = `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}`;
  return { year, month, day, hour, minute, weekday, localWallClock };
}

/**
 * Checks whether a given local hour/minute falls within quiet hours.
 * Handles both overnight windows (e.g. 22:00..08:00) and same-day windows (e.g. 12:00..14:00).
 * Interval semantics: [start, end) — start is inclusive, end is exclusive.
 */
export function isWithinQuietHours(
  localHour: number,
  localMinute: number,
  quietHours: QuietHoursWindow,
): boolean {
  const current = localHour * 60 + localMinute;
  const start = parseTimeToMinutes(quietHours.start);
  const end = parseTimeToMinutes(quietHours.end);

  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight quiet window (e.g. 22:00 to 08:00)
  return current >= start || current < end;
}

function matchesCadence(parts: ZonedParts, cadence: AutomationCadence): boolean {
  if (cadence.kind === 'daily') {
    return parts.hour === cadence.hour && parts.minute === cadence.minute;
  }
  if (cadence.kind === 'weekly') {
    return (
      cadence.weekdays.includes(parts.weekday) &&
      parts.hour === cadence.hour &&
      parts.minute === cadence.minute
    );
  }
  return true;
}

export function computeAutomationPreviewDigest(record: {
  title: string;
  targetActionKind: typeof PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND;
  cadence: AutomationCadence;
  timezone: string;
  quietHours: QuietHoursWindow;
  expiresAt: string;
  maxRuns: number;
  todoTemplate: InternalTodoTemplate;
}): string {
  const canonical = JSON.stringify({
    title: record.title,
    targetActionKind: record.targetActionKind,
    cadence: record.cadence,
    timezone: record.timezone,
    quietHours: record.quietHours,
    expiresAt: record.expiresAt,
    maxRuns: record.maxRuns,
    todoTemplate: record.todoTemplate,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Pure, side-effect-free dry-run schedule generator.
 * Computes exact upcoming runs respecting timezone, quietHours, expiresAt, and maxRuns.
 */
export function computeDryRunSchedulePreview(params: {
  record: PersonalAutomationRecord;
  fromIso: string;
  maxPreviewCount?: number;
}): DryRunSchedulePreview {
  const { record, fromIso } = params;
  const remainingRunBudget = Math.max(0, record.maxRuns - record.runsExecuted);
  const targetCount = Math.min(
    remainingRunBudget,
    Math.max(1, Math.min(params.maxPreviewCount ?? 10, 50)),
  );

  const startMs = Date.parse(fromIso);
  const expiresMs = Date.parse(record.expiresAt);
  const plannedOccurrences: SchedulePreviewOccurrence[] = [];
  const skippedQuietHours: SkippedQuietHourOccurrence[] = [];

  let stoppedByExpiration = false;
  let cappedByMaxRuns = false;

  if (remainingRunBudget === 0) {
    cappedByMaxRuns = true;
  } else if (startMs >= expiresMs) {
    stoppedByExpiration = true;
  } else if (record.cadence.kind === 'interval_minutes') {
    const stepMs = record.cadence.intervalMinutes * 60_000;
    // Align first candidate strictly after startMs (rounded up to next minute boundary)
    let cursorMs = Math.ceil((startMs + 1000) / 60_000) * 60_000;
    const maxIterations = 5000;
    let iterations = 0;

    while (
      plannedOccurrences.length < targetCount &&
      cursorMs < expiresMs &&
      iterations < maxIterations
    ) {
      iterations += 1;
      const candidate = new Date(cursorMs);
      const zoned = getZonedParts(candidate, record.timezone);
      if (isWithinQuietHours(zoned.hour, zoned.minute, record.quietHours)) {
        if (skippedQuietHours.length < 20) {
          skippedQuietHours.push({
            utcIso: candidate.toISOString(),
            localWallClock: zoned.localWallClock,
            reason: 'QUIET_HOURS_SUPPRESSED',
          });
        }
      } else {
        plannedOccurrences.push({
          runIndex: record.runsExecuted + plannedOccurrences.length + 1,
          utcIso: candidate.toISOString(),
          localWallClock: zoned.localWallClock,
          timezone: record.timezone,
          actionKind: PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND,
          todoTitle: record.todoTemplate.title,
        });
      }
      cursorMs += stepMs;
    }

    if (plannedOccurrences.length >= remainingRunBudget) {
      cappedByMaxRuns = true;
    } else if (cursorMs >= expiresMs) {
      stoppedByExpiration = true;
    }
  } else {
    // Daily or weekly cadence: scan forward by 1-minute steps around matching local time,
    // advancing day-by-day efficiently.
    // Start from the next whole minute after startMs.
    let cursorMs = Math.ceil((startMs + 1000) / 60_000) * 60_000;
    const maxHorizonMs = Math.min(expiresMs, startMs + 366 * 24 * 60 * 60_000);
    const targetMinutesOfDay =
      record.cadence.hour * 60 + record.cadence.minute;

    let guardSteps = 0;
    const maxGuardSteps = 1200;

    while (
      plannedOccurrences.length < targetCount &&
      cursorMs < maxHorizonMs &&
      guardSteps < maxGuardSteps
    ) {
      guardSteps += 1;
      const candidate = new Date(cursorMs);
      const zoned = getZonedParts(candidate, record.timezone);

      if (matchesCadence(zoned, record.cadence)) {
        if (isWithinQuietHours(zoned.hour, zoned.minute, record.quietHours)) {
          if (skippedQuietHours.length < 20) {
            skippedQuietHours.push({
              utcIso: candidate.toISOString(),
              localWallClock: zoned.localWallClock,
              reason: 'QUIET_HOURS_SUPPRESSED',
            });
          }
        } else {
          plannedOccurrences.push({
            runIndex: record.runsExecuted + plannedOccurrences.length + 1,
            utcIso: candidate.toISOString(),
            localWallClock: zoned.localWallClock,
            timezone: record.timezone,
            actionKind: PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND,
            todoTitle: record.todoTemplate.title,
          });
        }
        // Jump ahead 23 hours to land before the next day's target minute safely across DST transitions
        cursorMs += 23 * 60 * 60_000;
        continue;
      }

      // Compute approximate delta to target minute of day (handle DST conservatively)
      const currentMinutesOfDay = zoned.hour * 60 + zoned.minute;
      let deltaMinutes = targetMinutesOfDay - currentMinutesOfDay;
      if (deltaMinutes <= 0) {
        deltaMinutes += 24 * 60;
      }
      // Step conservatively (cap large jumps at 12h so DST shifts are never overshot)
      const stepMinutes = deltaMinutes > 720 ? 720 : deltaMinutes;
      cursorMs += stepMinutes * 60_000;
    }

    if (plannedOccurrences.length >= remainingRunBudget) {
      cappedByMaxRuns = true;
    } else if (cursorMs >= expiresMs) {
      stoppedByExpiration = true;
    }
  }

  const previewDigest = computeAutomationPreviewDigest(record);
  const summary = [
    `时区 ${record.timezone}`,
    `免打扰 ${record.quietHours.start}-${record.quietHours.end}`,
    `上限 ${record.maxRuns} 次（已执行 ${record.runsExecuted} 次）`,
    `到期 ${record.expiresAt}`,
    `预计触发 ${plannedOccurrences.length} 次（免打扰跳过 ${skippedQuietHours.length} 次）`,
    `仅限内部待办（零外部发送、零推理调用）`,
  ].join(' · ');

  return {
    previewId: `prev_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    previewDigest,
    generatedAt: fromIso,
    timezone: record.timezone,
    quietHours: { ...record.quietHours },
    expiresAt: record.expiresAt,
    maxRuns: record.maxRuns,
    remainingRunBudget,
    plannedOccurrences,
    skippedQuietHours,
    cappedByMaxRuns,
    stoppedByExpiration,
    sideEffectsExecuted: 0,
    todosCreated: 0,
    externalCallsAttempted: 0,
    modelInferencesAttempted: 0,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Contract Mapper (`PersonalAutomationRuleSchema` in contracts/specialized-w4.ts)
// ---------------------------------------------------------------------------

export function mapLifecycleStageToContract(
  stage: PersonalAutomationLifecycleStage,
): PersonalAutomationRule['lifecycleStage'] {
  switch (stage) {
    case 'draft_saved':
      return 'draft';
    case 'dry_run_previewed':
      return 'previewed';
    case 'activated':
      return 'active';
    case 'paused':
      return 'paused';
  }
}

export function toPersonalAutomationContractRule(
  record: PersonalAutomationRecord,
): PersonalAutomationRule {
  return PersonalAutomationRuleSchema.parse({
    automationId: record.automationId,
    tenantId: record.tenantId,
    projectId: record.projectId,
    ownerActorId: record.ownerActorId,
    title: record.title,
    lifecycleStage: mapLifecycleStageToContract(record.lifecycleStage),
    targetActionKind: record.targetActionKind,
    externalSendBlocked: record.externalSendBlocked,
    triggerSpec: record.triggerSpec,
    previewSummary: record.previewSummary,
    previewedAt: record.previewedAt,
    activatedAt: record.activatedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
}

// ---------------------------------------------------------------------------
// PersonalAutomationService (In-Memory Authoritative State Machine)
// ---------------------------------------------------------------------------

function cloneRecord(record: PersonalAutomationRecord): PersonalAutomationRecord {
  return structuredClone(record);
}

function makeAuditEntry(params: {
  eventType: PersonalAutomationAuditEventType;
  actorId: string;
  occurredAt: string;
  version: number;
  stageAfter: PersonalAutomationLifecycleStage;
  detail: string;
}): PersonalAutomationAuditEntry {
  return {
    auditId: `aud_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    eventType: params.eventType,
    actorId: params.actorId,
    occurredAt: params.occurredAt,
    version: params.version,
    stageAfter: params.stageAfter,
    detail: params.detail,
  };
}

export class PersonalAutomationService {
  private readonly store = new Map<string, PersonalAutomationRecord>();

  /**
   * Stage 1: Save Draft (`draft_saved`).
   * Saving a draft NEVER activates execution and strictly enforces `internal_todo_only`.
   */
  saveDraft(input: SaveAutomationDraftInput): PersonalAutomationRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    TenantIdSchema.parse(input.tenantId);
    ProjectIdSchema.parse(input.projectId);
    ActorIdSchema.parse(input.ownerActorId);

    assertInternalTodoOnlyAction({
      targetActionKind:
        input.targetActionKind ?? PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND,
      externalSendBlocked: input.externalSendBlocked,
      extraActionDirectives: input.extraActionDirectives,
    });

    const title = input.title.trim();
    if (title.length === 0 || title.length > 240) {
      throw new PersonalAutomationError(
        'INVALID_SCHEDULE_CADENCE',
        'Title must be between 1 and 240 characters.',
        422,
      );
    }

    const parsedCadence = AutomationCadenceSchema.safeParse(input.cadence);
    if (!parsedCadence.success) {
      throw new PersonalAutomationError(
        'INVALID_SCHEDULE_CADENCE',
        parsedCadence.error.issues[0]?.message ?? 'Invalid schedule cadence.',
        422,
      );
    }

    const parsedTemplate = InternalTodoTemplateSchema.safeParse(input.todoTemplate);
    if (!parsedTemplate.success) {
      throw new PersonalAutomationError(
        'INVALID_SCHEDULE_CADENCE',
        parsedTemplate.error.issues[0]?.message ?? 'Invalid internal todo template.',
        422,
      );
    }

    const timezone = assertValidTimezone(input.timezone ?? 'Asia/Shanghai');
    const quietHours = assertValidQuietHours(
      input.quietHours ?? { start: '22:00', end: '08:00' },
    );
    const defaultExpiry = new Date(
      Date.parse(nowIso) + 30 * 24 * 60 * 60_000,
    ).toISOString();
    const expiresAt = assertValidExpiration(
      input.expiresAt ?? defaultExpiry,
      nowIso,
    );
    const maxRuns = assertValidMaxRuns(input.maxRuns ?? 30);

    const automationId =
      input.automationId?.trim() ||
      `pauto_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    if (this.store.has(automationId)) {
      throw new PersonalAutomationError(
        'INVALID_STAGE_TRANSITION',
        `Automation "${automationId}" already exists.`,
        409,
      );
    }

    const record: PersonalAutomationRecord = {
      automationId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      ownerActorId: input.ownerActorId,
      title,
      lifecycleStage: 'draft_saved',
      version: 1,
      targetActionKind: PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND,
      externalSendBlocked: true,
      autonomousInferenceBlocked: true,
      cadence: parsedCadence.data,
      triggerSpec: formatTriggerSpec(parsedCadence.data),
      timezone,
      quietHours,
      expiresAt,
      maxRuns,
      runsExecuted: 0,
      todoTemplate: parsedTemplate.data,
      previewSummary: null,
      previewDigest: null,
      previewedAt: null,
      lastPreview: null,
      activatedAt: null,
      activatedBy: null,
      pausedAt: null,
      pausedBy: null,
      pauseReason: null,
      createdTodos: [],
      auditTrail: [
        makeAuditEntry({
          eventType: 'draft_saved',
          actorId: input.ownerActorId,
          occurredAt: nowIso,
          version: 1,
          stageAfter: 'draft_saved',
          detail: `保存个人自动化草稿（仅限内部待办，未启用执行）：${title}`,
        }),
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Validate against frozen contract schema
    toPersonalAutomationContractRule(record);

    this.store.set(automationId, record);
    return cloneRecord(record);
  }

  /**
   * Lists personal automations strictly owned by the caller within authorized tenant/projects.
   */
  listByOwner(
    tenantId: string,
    ownerActorId: string,
    allowedProjectIds: readonly string[],
  ): PersonalAutomationRecord[] {
    const allowedSet = new Set(allowedProjectIds);
    const results: PersonalAutomationRecord[] = [];
    for (const record of this.store.values()) {
      if (
        record.tenantId === tenantId &&
        record.ownerActorId === ownerActorId &&
        allowedSet.has(record.projectId)
      ) {
        results.push(cloneRecord(record));
      }
    }
    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Retrieves a single automation strictly scoped to tenant + owner + authorized project.
   * Returns `null` for both missing and unauthorized records (G05 uniform 404).
   */
  getForOwner(
    automationId: string,
    tenantId: string,
    ownerActorId: string,
    allowedProjectIds: readonly string[],
  ): PersonalAutomationRecord | null {
    const record = this.store.get(automationId);
    if (!record) return null;
    if (
      record.tenantId !== tenantId ||
      record.ownerActorId !== ownerActorId ||
      !allowedProjectIds.includes(record.projectId)
    ) {
      return null;
    }
    return cloneRecord(record);
  }

  private requireOwnedRecord(
    automationId: string,
    tenantId: string,
    ownerActorId: string,
    allowedProjectIds: readonly string[],
    expectedVersion?: number,
  ): PersonalAutomationRecord {
    const record = this.store.get(automationId);
    if (
      !record ||
      record.tenantId !== tenantId ||
      record.ownerActorId !== ownerActorId ||
      !allowedProjectIds.includes(record.projectId)
    ) {
      throw new PersonalAutomationError(
        'AUTOMATION_NOT_FOUND',
        'Resource not found',
        404,
      );
    }
    if (expectedVersion !== undefined && record.version !== expectedVersion) {
      throw new PersonalAutomationError(
        'VERSION_MISMATCH',
        `Version mismatch: expected v${record.version}, received v${expectedVersion}.`,
        412,
      );
    }
    return record;
  }

  /**
   * Edits a draft (or paused/previewed automation). Resets stage to `draft_saved`
   * so any configuration change requires a fresh dry-run preview before activation.
   */
  updateDraft(
    automationId: string,
    tenantId: string,
    ownerActorId: string,
    allowedProjectIds: readonly string[],
    input: UpdateAutomationDraftInput,
  ): PersonalAutomationRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const record = this.requireOwnedRecord(
      automationId,
      tenantId,
      ownerActorId,
      allowedProjectIds,
      input.expectedVersion,
    );

    if (record.lifecycleStage === 'activated') {
      throw new PersonalAutomationError(
        'MUST_PAUSE_BEFORE_EDITING',
        'Active automation must be paused before modifying its schedule or todo template.',
        409,
      );
    }

    assertInternalTodoOnlyAction({
      targetActionKind:
        input.targetActionKind ?? PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND,
      externalSendBlocked: input.externalSendBlocked,
      extraActionDirectives: input.extraActionDirectives,
    });

    if (input.title !== undefined) {
      const trimmed = input.title.trim();
      if (trimmed.length === 0 || trimmed.length > 240) {
        throw new PersonalAutomationError(
          'INVALID_SCHEDULE_CADENCE',
          'Title must be between 1 and 240 characters.',
          422,
        );
      }
      record.title = trimmed;
    }

    if (input.cadence !== undefined) {
      const parsedCadence = AutomationCadenceSchema.safeParse(input.cadence);
      if (!parsedCadence.success) {
        throw new PersonalAutomationError(
          'INVALID_SCHEDULE_CADENCE',
          parsedCadence.error.issues[0]?.message ?? 'Invalid schedule cadence.',
          422,
        );
      }
      record.cadence = parsedCadence.data;
      record.triggerSpec = formatTriggerSpec(parsedCadence.data);
    }

    if (input.timezone !== undefined) {
      record.timezone = assertValidTimezone(input.timezone);
    }
    if (input.quietHours !== undefined) {
      record.quietHours = assertValidQuietHours(input.quietHours);
    }
    if (input.expiresAt !== undefined) {
      record.expiresAt = assertValidExpiration(input.expiresAt, nowIso);
    }
    if (input.maxRuns !== undefined) {
      record.maxRuns = assertValidMaxRuns(input.maxRuns);
    }
    if (input.todoTemplate !== undefined) {
      const parsedTemplate = InternalTodoTemplateSchema.safeParse(
        input.todoTemplate,
      );
      if (!parsedTemplate.success) {
        throw new PersonalAutomationError(
          'INVALID_SCHEDULE_CADENCE',
          parsedTemplate.error.issues[0]?.message ?? 'Invalid todo template.',
          422,
        );
      }
      record.todoTemplate = parsedTemplate.data;
    }

    // Any edit invalidates prior preview so owner must re-preview before activation
    record.lifecycleStage = 'draft_saved';
    record.previewSummary = null;
    record.previewDigest = null;
    record.previewedAt = null;
    record.lastPreview = null;
    record.version += 1;
    record.updatedAt = nowIso;
    record.auditTrail.push(
      makeAuditEntry({
        eventType: 'draft_updated',
        actorId: ownerActorId,
        occurredAt: nowIso,
        version: record.version,
        stageAfter: 'draft_saved',
        detail: '更新草稿配置并重置预演状态（启用前须重新空跑预演）',
      }),
    );

    toPersonalAutomationContractRule(record);
    return cloneRecord(record);
  }

  /**
   * Stage 2: Dry-Run Preview (`dry_run_previewed`).
   * Renders exact schedule (timezone, quiet hours, expiration, max-run cap)
   * with strictly ZERO side effects.
   */
  runDryRunPreview(
    automationId: string,
    tenantId: string,
    ownerActorId: string,
    allowedProjectIds: readonly string[],
    input: DryRunPreviewInput = {},
  ): { automation: PersonalAutomationRecord; preview: DryRunSchedulePreview } {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const record = this.requireOwnedRecord(
      automationId,
      tenantId,
      ownerActorId,
      allowedProjectIds,
      input.expectedVersion,
    );

    if (record.lifecycleStage === 'activated') {
      throw new PersonalAutomationError(
        'INVALID_STAGE_TRANSITION',
        'Active automation cannot be reverted to previewed without pausing first.',
        409,
      );
    }

    assertInternalTodoOnlyAction({
      targetActionKind: record.targetActionKind,
      externalSendBlocked: record.externalSendBlocked,
    });

    const fromIso = input.fromIso ?? nowIso;
    const preview = computeDryRunSchedulePreview({
      record,
      fromIso,
      maxPreviewCount: input.maxPreviewCount,
    });

    // Zero side effects invariant
    record.lifecycleStage = 'dry_run_previewed';
    record.previewSummary = preview.summary;
    record.previewDigest = preview.previewDigest;
    record.previewedAt = nowIso;
    record.lastPreview = preview;
    record.version += 1;
    record.updatedAt = nowIso;
    record.auditTrail.push(
      makeAuditEntry({
        eventType: 'dry_run_previewed',
        actorId: ownerActorId,
        occurredAt: nowIso,
        version: record.version,
        stageAfter: 'dry_run_previewed',
        detail: `空跑预演完成（零副作用）：${preview.summary}`,
      }),
    );

    toPersonalAutomationContractRule(record);
    return {
      automation: cloneRecord(record),
      preview: structuredClone(preview),
    };
  }

  /**
   * Stage 3: Activate (`activated`).
   * Requires prior `dry_run_previewed` stage, explicit owner confirmation
   * (`activatedBy`, `timezone`, `quietHours`, `expiresAt`, `maxRuns`), and
   * strictly rejects any action kind other than `internal_todo_only`.
   */
  activate(
    automationId: string,
    tenantId: string,
    ownerActorId: string,
    allowedProjectIds: readonly string[],
    input: ActivateAutomationInput,
  ): PersonalAutomationRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const record = this.requireOwnedRecord(
      automationId,
      tenantId,
      ownerActorId,
      allowedProjectIds,
      input.expectedVersion,
    );

    // 1. Hard restriction to internal_todo_only (defense-in-depth + audit record)
    try {
      assertInternalTodoOnlyAction({
        targetActionKind: input.targetActionKind,
        externalSendBlocked: input.externalSendBlocked,
        extraActionDirectives: input.extraActionDirectives,
      });
    } catch (err) {
      record.auditTrail.push(
        makeAuditEntry({
          eventType: 'forbidden_action_rejected',
          actorId: ownerActorId,
          occurredAt: nowIso,
          version: record.version,
          stageAfter: record.lifecycleStage,
          detail:
            err instanceof Error
              ? err.message
              : 'Forbidden external/inference action rejected during activation',
        }),
      );
      throw err;
    }

    // 2. Strict lifecycle separation: MUST be previewed before activation
    if (
      record.lifecycleStage !== 'dry_run_previewed' ||
      !record.previewedAt ||
      !record.previewDigest
    ) {
      throw new PersonalAutomationError(
        'PREVIEW_REQUIRED_BEFORE_ACTIVATION',
        `Cannot activate automation from stage "${record.lifecycleStage}"; dry-run preview is mandatory before activation.`,
        409,
      );
    }

    // 3. Explicit owner confirmation
    if (input.ownerConfirmation !== true) {
      throw new PersonalAutomationError(
        'OWNER_CONFIRMATION_REQUIRED',
        'Explicit ownerConfirmation=true is required to activate a personal automation.',
        422,
      );
    }

    if (input.activatedBy.trim() !== record.ownerActorId) {
      throw new PersonalAutomationError(
        'OWNER_CONFIRMATION_REQUIRED',
        `activatedBy ("${input.activatedBy}") must explicitly match ownerActorId ("${record.ownerActorId}").`,
        403,
      );
    }

    // 4. Validate confirmed schedule guardrails match the previewed configuration
    const confirmedTimezone = assertValidTimezone(input.timezone);
    const confirmedQuietHours = assertValidQuietHours(input.quietHours);
    const confirmedExpiresAt = assertValidExpiration(input.expiresAt, nowIso);
    const confirmedMaxRuns = assertValidMaxRuns(input.maxRuns);

    const confirmedDigest = computeAutomationPreviewDigest({
      title: record.title,
      targetActionKind: PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND,
      cadence: record.cadence,
      timezone: confirmedTimezone,
      quietHours: confirmedQuietHours,
      expiresAt: confirmedExpiresAt,
      maxRuns: confirmedMaxRuns,
      todoTemplate: record.todoTemplate,
    });

    if (confirmedDigest !== record.previewDigest) {
      throw new PersonalAutomationError(
        'PREVIEW_STALE_REPREVIEW_REQUIRED',
        'Confirmed schedule parameters differ from the last dry-run preview; save changes and re-run dry-run preview before activating.',
        409,
      );
    }

    if (
      input.expectedPreviewDigest &&
      input.expectedPreviewDigest !== record.previewDigest
    ) {
      throw new PersonalAutomationError(
        'PREVIEW_STALE_REPREVIEW_REQUIRED',
        'Provided expectedPreviewDigest does not match the latest dry-run preview digest.',
        409,
      );
    }

    // Ensure activatedAt >= previewedAt
    const activatedAt =
      Date.parse(nowIso) < Date.parse(record.previewedAt)
        ? record.previewedAt
        : nowIso;

    record.lifecycleStage = 'activated';
    record.timezone = confirmedTimezone;
    record.quietHours = confirmedQuietHours;
    record.expiresAt = confirmedExpiresAt;
    record.maxRuns = confirmedMaxRuns;
    record.activatedAt = activatedAt;
    record.activatedBy = input.activatedBy;
    record.pausedAt = null;
    record.pausedBy = null;
    record.pauseReason = null;
    record.version += 1;
    record.updatedAt = activatedAt;
    record.auditTrail.push(
      makeAuditEntry({
        eventType: 'activated',
        actorId: input.activatedBy,
        occurredAt: activatedAt,
        version: record.version,
        stageAfter: 'activated',
        detail: `负责人 ${input.activatedBy} 显式确认启用（仅限内部待办 · 时区 ${confirmedTimezone} · 免打扰 ${confirmedQuietHours.start}-${confirmedQuietHours.end} · 上限 ${confirmedMaxRuns} 次 · 到期 ${confirmedExpiresAt}）`,
      }),
    );

    toPersonalAutomationContractRule(record);
    return cloneRecord(record);
  }

  /**
   * Stage 4: Pause (`paused`).
   * Immediately halts future schedule ticks without deleting any audit trail.
   */
  pause(
    automationId: string,
    tenantId: string,
    ownerActorId: string,
    allowedProjectIds: readonly string[],
    input: PauseAutomationInput,
  ): PersonalAutomationRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const record = this.requireOwnedRecord(
      automationId,
      tenantId,
      ownerActorId,
      allowedProjectIds,
      input.expectedVersion,
    );

    if (record.lifecycleStage !== 'activated') {
      throw new PersonalAutomationError(
        'INVALID_STAGE_TRANSITION',
        `Only an activated automation can be paused (current stage: "${record.lifecycleStage}").`,
        409,
      );
    }

    if (input.pausedBy.trim() !== record.ownerActorId) {
      throw new PersonalAutomationError(
        'OWNER_CONFIRMATION_REQUIRED',
        `pausedBy ("${input.pausedBy}") must match ownerActorId ("${record.ownerActorId}").`,
        403,
      );
    }

    const reason = input.reason?.trim() || '负责人手动暂停';
    record.lifecycleStage = 'paused';
    record.pausedAt = nowIso;
    record.pausedBy = input.pausedBy;
    record.pauseReason = reason;
    record.version += 1;
    record.updatedAt = nowIso;

    // Audit trail is append-only and NEVER deleted on pause
    record.auditTrail.push(
      makeAuditEntry({
        eventType: 'paused',
        actorId: input.pausedBy,
        occurredAt: nowIso,
        version: record.version,
        stageAfter: 'paused',
        detail: `负责人暂停自动化（已立即停止后续调度，审计留痕完整保留）：${reason}`,
      }),
    );

    toPersonalAutomationContractRule(record);
    return cloneRecord(record);
  }

  /**
   * Runtime Schedule Tick Evaluator & Executor.
   * Enforces every guardrail synchronously:
   * - draft_saved / dry_run_previewed / paused NEVER execute
   * - targetActionKind MUST be internal_todo_only
   * - quietHours suppress execution
   * - expiresAt halts execution
   * - an already executed UTC instant cannot create another todo
   * - maxRuns halts execution
   */
  evaluateAndExecuteTick(
    automationId: string,
    tickUtcIso: string,
  ): EvaluateScheduleTickResult {
    const record = this.store.get(automationId);
    if (!record) {
      throw new PersonalAutomationError(
        'AUTOMATION_NOT_FOUND',
        'Resource not found',
        404,
      );
    }

    assertInternalTodoOnlyAction({
      targetActionKind: record.targetActionKind,
      externalSendBlocked: record.externalSendBlocked,
    });

    if (record.lifecycleStage === 'draft_saved') {
      record.auditTrail.push(
        makeAuditEntry({
          eventType: 'tick_halted_not_active',
          actorId: 'scheduler_guard',
          occurredAt: tickUtcIso,
          version: record.version,
          stageAfter: record.lifecycleStage,
          detail: '草稿状态绝不执行调度任务',
        }),
      );
      return {
        executed: false,
        haltReason: 'DRAFT_NEVER_EXECUTES',
        todo: null,
        automation: cloneRecord(record),
      };
    }

    if (record.lifecycleStage === 'paused') {
      record.auditTrail.push(
        makeAuditEntry({
          eventType: 'tick_halted_paused',
          actorId: 'scheduler_guard',
          occurredAt: tickUtcIso,
          version: record.version,
          stageAfter: record.lifecycleStage,
          detail: '自动化已暂停，调度触发已立即拦截',
        }),
      );
      return {
        executed: false,
        haltReason: 'AUTOMATION_PAUSED',
        todo: null,
        automation: cloneRecord(record),
      };
    }

    if (record.lifecycleStage !== 'activated') {
      record.auditTrail.push(
        makeAuditEntry({
          eventType: 'tick_halted_not_active',
          actorId: 'scheduler_guard',
          occurredAt: tickUtcIso,
          version: record.version,
          stageAfter: record.lifecycleStage,
          detail: `当前阶段为 ${record.lifecycleStage}，未启用执行`,
        }),
      );
      return {
        executed: false,
        haltReason: 'AUTOMATION_NOT_ACTIVE',
        todo: null,
        automation: cloneRecord(record),
      };
    }

    const tickUtcMs = Date.parse(tickUtcIso);
    if (tickUtcMs >= Date.parse(record.expiresAt)) {
      record.auditTrail.push(
        makeAuditEntry({
          eventType: 'tick_halted_expired',
          actorId: 'scheduler_guard',
          occurredAt: tickUtcIso,
          version: record.version,
          stageAfter: record.lifecycleStage,
          detail: `已超过到期时间 ${record.expiresAt}，停止触发`,
        }),
      );
      return {
        executed: false,
        haltReason: 'AUTOMATION_EXPIRED',
        todo: null,
        automation: cloneRecord(record),
      };
    }

    // Match the instant against this rule's successful ticks, even after its last run.
    if (record.createdTodos.some(todo => Date.parse(todo.scheduledForUtc) === tickUtcMs)) {
      return {
        executed: false,
        haltReason: 'DUPLICATE_SCHEDULE_TICK',
        todo: null,
        automation: cloneRecord(record),
      };
    }

    if (record.runsExecuted >= record.maxRuns) {
      record.auditTrail.push(
        makeAuditEntry({
          eventType: 'tick_halted_max_runs',
          actorId: 'scheduler_guard',
          occurredAt: tickUtcIso,
          version: record.version,
          stageAfter: record.lifecycleStage,
          detail: `已达最大运行上限 ${record.maxRuns} 次，停止触发`,
        }),
      );
      return {
        executed: false,
        haltReason: 'MAX_RUNS_REACHED',
        todo: null,
        automation: cloneRecord(record),
      };
    }

    const zoned = getZonedParts(new Date(tickUtcMs), record.timezone);
    if (isWithinQuietHours(zoned.hour, zoned.minute, record.quietHours)) {
      record.auditTrail.push(
        makeAuditEntry({
          eventType: 'tick_skipped_quiet_hours',
          actorId: 'scheduler_guard',
          occurredAt: tickUtcIso,
          version: record.version,
          stageAfter: record.lifecycleStage,
          detail: `本地时间 ${zoned.localWallClock} (${record.timezone}) 处于免打扰时段 ${record.quietHours.start}-${record.quietHours.end}，跳过本次触发`,
        }),
      );
      return {
        executed: false,
        haltReason: 'SKIPPED_QUIET_HOURS',
        todo: null,
        automation: cloneRecord(record),
      };
    }

    // Strictly internal todo creation — zero external messages / emails / payments / model inference
    record.runsExecuted += 1;
    const todo: InternalTodoExecutionRecord = {
      todoId: `todo_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      automationId: record.automationId,
      tenantId: record.tenantId,
      projectId: record.projectId,
      ownerActorId: record.ownerActorId,
      runIndex: record.runsExecuted,
      title: record.todoTemplate.title,
      checklist: [...record.todoTemplate.checklist],
      priority: record.todoTemplate.priority,
      actionKind: PERSONAL_AUTOMATION_ALLOWED_ACTION_KIND,
      externalCalls: 0,
      modelInferences: 0,
      scheduledForUtc: tickUtcIso,
      localWallClock: zoned.localWallClock,
      createdAt: tickUtcIso,
    };

    record.createdTodos.push(todo);
    record.updatedAt = tickUtcIso;
    record.auditTrail.push(
      makeAuditEntry({
        eventType: 'tick_executed_internal_todo',
        actorId: 'scheduler_internal_todo',
        occurredAt: tickUtcIso,
        version: record.version,
        stageAfter: record.lifecycleStage,
        detail: `第 ${record.runsExecuted}/${record.maxRuns} 次执行：生成内部待办「${todo.title}」（零外部发送、零推理调用）`,
      }),
    );

    return {
      executed: true,
      haltReason: null,
      todo: structuredClone(todo),
      automation: cloneRecord(record),
    };
  }
}

declare global {
  var __opcorbitPersonalAutomationServiceD3a:
    | PersonalAutomationService
    | undefined;
}

export function getPersonalAutomationService(): PersonalAutomationService {
  if (!globalThis.__opcorbitPersonalAutomationServiceD3a) {
    globalThis.__opcorbitPersonalAutomationServiceD3a =
      new PersonalAutomationService();
  }
  return globalThis.__opcorbitPersonalAutomationServiceD3a;
}

export function resetPersonalAutomationService(): PersonalAutomationService {
  const fresh = new PersonalAutomationService();
  globalThis.__opcorbitPersonalAutomationServiceD3a = fresh;
  return fresh;
}
