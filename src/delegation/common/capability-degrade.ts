import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ExtendedLifecycleOptRecordSchema,
  type ExtendedLifecycleOptRecord,
} from '@contracts/extended-w3';
import {
  ActorIdSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from '@contracts/identity';

export class CapabilityDegradeDomainError extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'CapabilityDegradeDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function deterministicId(prefix: string, seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}_${digest}`;
}

/* ==========================================================================
 * 1. Grok Accounting & Capability Separation (`US-161` · L2)
 * - Strictly separate from BYOS (`agy`/`codex`), BYOK, and N1X (`n1x_vllm`).
 * - Zero cross-inference across same-name Grok Bot / Grok CLI / Grok API or
 *   proximate timestamps: merge ONLY on explicit verifiable correlation ID.
 * - Connection events stay strictly in serviceStatusEvents (NEVER increment
 *   chatCount, apiCallCount, or billableCount).
 * - Mirror duplicates never inflate counts or spend.
 * ========================================================================== */

export const ISOLATED_CORE_CHANNELS = [
  'byok',
  'byos_internal_self_use',
  'n1x_vllm',
] as const;

export const GrokEventRoleSchema = z.enum([
  'grok_bot',
  'grok_cli',
  'grok_api',
  'grok_connection_event',
]);

export const GrokActivityRecordSchema = z.object({
  eventId: z.string().min(3).max(128),
  mirrorKey: z.string().min(3).max(160),
  role: GrokEventRoleSchema,
  displayName: z.string().min(1).max(160),
  originApp: z.string().min(1).max(120),
  receivingTool: z.string().min(1).max(120),
  knownModel: z.string().min(1).max(120).nullable().default(null),
  /**
   * Explicit cryptographically/provider verifiable correlation token.
   * Null/empty means this event MUST NOT be linked to any other event even if
   * displayName and timestamp are 100% identical!
   */
  verifiableCorrelationId: z.string().min(6).max(128).nullable().default(null),
  costKnown: z.boolean().default(false),
  costCents: z.number().int().nonnegative().nullable().default(null),
  currency: z.string().min(3).max(8).default('USD'),
  observedAt: IsoTimestampSchema,
});

export const GrokSeparationInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  actorId: ActorIdSchema,
  syntheticOnly: z.literal(true),
  events: z.array(GrokActivityRecordSchema),
  generatedAt: IsoTimestampSchema.optional(),
});

export type GrokEventRole = z.infer<typeof GrokEventRoleSchema>;
export type GrokActivityRecord = z.infer<typeof GrokActivityRecordSchema>;
export type GrokSeparationInput = z.input<typeof GrokSeparationInputSchema>;

export type GrokMeteringAttribution =
  | 'grok_bot_channel'
  | 'grok_cli_channel'
  | 'grok_api_direct'
  | 'service_status_only';

export interface ClassifiedGrokEvent {
  eventId: string;
  role: GrokEventRole;
  displayName: string;
  originApp: string;
  receivingTool: string;
  knownModel: string;
  invocationType: 'bot_chat' | 'cli_invocation' | 'model_api_call' | 'connection_status';
  meteringAttribution: GrokMeteringAttribution;
  verifiableCorrelationId: string | null;
  costKnown: boolean;
  costCents: number | null;
  currency: string;
  mergedMirrorKeys: string[];
  observedAt: string;
}

export interface CorrelatedGrokGroup {
  verifiableCorrelationId: string;
  rolesPresent: GrokEventRole[];
  eventIds: string[];
  originApps: string[];
  receivingTools: string[];
  knownModels: string[];
  basis: 'verifiable_correlation_id';
}

export interface GrokSeparationResult {
  usId: 'US-161';
  runId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  syntheticOnly: true;
  isolatedFromChannels: readonly ['byok', 'byos_internal_self_use', 'n1x_vllm'];
  crossChannelInferenceForbidden: true;
  zeroCrossInferenceByNameOrTime: true;
  connectionEventsExcludedFromChatAndBilling: true;
  mirrorsNeverInflateCount: true;
  rawEventCount: number;
  dedupedEventCount: number;
  duplicateMirrorsCollapsed: number;
  botChatCount: number;
  cliInvocationCount: number;
  apiCallCount: number;
  billableEventCount: number;
  serviceStatusEventCount: number;
  knownGrokSpendCents: number;
  unknownGrokCostCount: number;
  botEvents: ClassifiedGrokEvent[];
  cliEvents: ClassifiedGrokEvent[];
  apiEvents: ClassifiedGrokEvent[];
  serviceStatusEvents: ClassifiedGrokEvent[];
  correlatedGroups: CorrelatedGrokGroup[];
  uncorrelatedEvents: ClassifiedGrokEvent[];
  l2Record: ExtendedLifecycleOptRecord;
  generatedAt: string;
}

function classifyRoleMetadata(role: GrokEventRole): {
  invocationType: ClassifiedGrokEvent['invocationType'];
  meteringAttribution: GrokMeteringAttribution;
} {
  switch (role) {
    case 'grok_bot':
      return { invocationType: 'bot_chat', meteringAttribution: 'grok_bot_channel' };
    case 'grok_cli':
      return { invocationType: 'cli_invocation', meteringAttribution: 'grok_cli_channel' };
    case 'grok_api':
      return { invocationType: 'model_api_call', meteringAttribution: 'grok_api_direct' };
    case 'grok_connection_event':
      return {
        invocationType: 'connection_status',
        meteringAttribution: 'service_status_only',
      };
  }
}

export function separateGrokAccountingAndCapabilities(
  rawInput: GrokSeparationInput,
): GrokSeparationResult {
  const input = GrokSeparationInputSchema.parse(rawInput);
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  // Deduplicate mirror copies strictly by (role, eventId) — never merging different roles!
  const grouped = new Map<string, GrokActivityRecord[]>();
  const sorted = [...input.events].sort((a, b) => {
    const rCmp = a.role.localeCompare(b.role);
    if (rCmp !== 0) return rCmp;
    const idCmp = a.eventId.localeCompare(b.eventId);
    if (idCmp !== 0) return idCmp;
    return a.mirrorKey.localeCompare(b.mirrorKey);
  });

  for (const ev of sorted) {
    const key = `${ev.role}::${ev.eventId}`;
    const list = grouped.get(key) ?? [];
    list.push(ev);
    grouped.set(key, list);
  }

  let duplicateMirrorsCollapsed = 0;
  const botEvents: ClassifiedGrokEvent[] = [];
  const cliEvents: ClassifiedGrokEvent[] = [];
  const apiEvents: ClassifiedGrokEvent[] = [];
  const serviceStatusEvents: ClassifiedGrokEvent[] = [];
  const allNonStatusEvents: ClassifiedGrokEvent[] = [];

  for (const occurrences of grouped.values()) {
    duplicateMirrorsCollapsed += Math.max(0, occurrences.length - 1);
    const primary = occurrences[0]!;
    const mergedMirrorKeys = Array.from(
      new Set(occurrences.map((o) => o.mirrorKey)),
    ).sort((a, b) => a.localeCompare(b));
    const meta = classifyRoleMetadata(primary.role);

    const isConnection = primary.role === 'grok_connection_event';
    const costKnown = !isConnection && primary.costKnown && primary.costCents !== null;
    const classified: ClassifiedGrokEvent = {
      eventId: primary.eventId,
      role: primary.role,
      displayName: primary.displayName,
      originApp: primary.originApp,
      receivingTool: primary.receivingTool,
      knownModel: primary.knownModel ?? 'unknown',
      invocationType: meta.invocationType,
      meteringAttribution: meta.meteringAttribution,
      verifiableCorrelationId: isConnection ? null : primary.verifiableCorrelationId,
      costKnown,
      costCents: costKnown ? primary.costCents : null,
      currency: primary.currency.toUpperCase(),
      mergedMirrorKeys,
      observedAt: primary.observedAt,
    };

    if (classified.role === 'grok_connection_event') {
      serviceStatusEvents.push(classified);
    } else {
      allNonStatusEvents.push(classified);
      if (classified.role === 'grok_bot') botEvents.push(classified);
      else if (classified.role === 'grok_cli') cliEvents.push(classified);
      else apiEvents.push(classified);
    }
  }

  // Group ONLY on explicit verifiableCorrelationId across distinct operational events.
  // NEVER correlate by displayName or timestamp!
  const corrBuckets = new Map<string, ClassifiedGrokEvent[]>();
  const uncorrelatedEvents: ClassifiedGrokEvent[] = [];

  for (const ev of allNonStatusEvents) {
    if (!ev.verifiableCorrelationId) {
      uncorrelatedEvents.push(ev);
      continue;
    }
    const list = corrBuckets.get(ev.verifiableCorrelationId) ?? [];
    list.push(ev);
    corrBuckets.set(ev.verifiableCorrelationId, list);
  }

  const correlatedGroups: CorrelatedGrokGroup[] = [];
  for (const [corrId, members] of [...corrBuckets.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    // Only form a correlated group when >= 2 events share the verifiableCorrelationId
    if (members.length < 2) {
      uncorrelatedEvents.push(...members);
      continue;
    }
    correlatedGroups.push({
      verifiableCorrelationId: corrId,
      rolesPresent: Array.from(new Set(members.map((m) => m.role))).sort((a, b) =>
        a.localeCompare(b),
      ),
      eventIds: members.map((m) => m.eventId).sort((a, b) => a.localeCompare(b)),
      originApps: Array.from(new Set(members.map((m) => m.originApp))).sort((a, b) =>
        a.localeCompare(b),
      ),
      receivingTools: Array.from(new Set(members.map((m) => m.receivingTool))).sort(
        (a, b) => a.localeCompare(b),
      ),
      knownModels: Array.from(new Set(members.map((m) => m.knownModel))).sort((a, b) =>
        a.localeCompare(b),
      ),
      basis: 'verifiable_correlation_id',
    });
  }

  const billableEventCount = apiEvents.filter((e) => e.costKnown).length;
  const knownGrokSpendCents = allNonStatusEvents.reduce(
    (sum, e) => sum + (e.costKnown && e.costCents !== null ? e.costCents : 0),
    0,
  );
  const unknownGrokCostCount = allNonStatusEvents.filter((e) => !e.costKnown).length;

  const runId = deterministicId(
    'grok_sep',
    `${input.tenantId}:${input.projectId}:${botEvents.length}:${cliEvents.length}:${apiEvents.length}:${serviceStatusEvents.length}`,
  );

  const l2Record = ExtendedLifecycleOptRecordSchema.parse({
    recordId: deterministicId('l2_161', runId),
    tenantId: input.tenantId,
    usId: 'US-161',
    category: 'l2_lifecycle',
    explicitOptIn: true,
    nonDestructive: true,
    auditSummary: `Grok separated from BYOK/BYOS/N1X: bot=${botEvents.length}, cli=${cliEvents.length}, api=${apiEvents.length}, statusOnly=${serviceStatusEvents.length}, correlatedGroups=${correlatedGroups.length}`,
    recordedAt: generatedAt,
  });

  return {
    usId: 'US-161',
    runId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    syntheticOnly: true,
    isolatedFromChannels: ISOLATED_CORE_CHANNELS,
    crossChannelInferenceForbidden: true,
    zeroCrossInferenceByNameOrTime: true,
    connectionEventsExcludedFromChatAndBilling: true,
    mirrorsNeverInflateCount: true,
    rawEventCount: input.events.length,
    dedupedEventCount: grouped.size,
    duplicateMirrorsCollapsed,
    botChatCount: botEvents.length,
    cliInvocationCount: cliEvents.length,
    apiCallCount: apiEvents.length,
    billableEventCount,
    serviceStatusEventCount: serviceStatusEvents.length,
    knownGrokSpendCents,
    unknownGrokCostCount,
    botEvents,
    cliEvents,
    apiEvents,
    serviceStatusEvents,
    correlatedGroups,
    uncorrelatedEvents,
    l2Record,
    generatedAt,
  };
}

/* ==========================================================================
 * 2. Multi-Tool Capability Inventory (`US-162` · L2)
 * - Inventory & manual source backfill ONLY; NEVER activates connections or
 *   adds execution capabilities (`connectionsActivatedCount: 0`).
 * - Each tool shows evidenceDate, verifiableCapabilities, knownGaps,
 *   allowedNextSteps, and explicit pending_verification when evidence is absent.
 * - Compares Claude Code review comments vs Cursor changes strictly by version.
 * - External changes & reviews NEVER count as user utterances (`userUtteranceCountDelta: 0`).
 * ========================================================================== */

export const ExternalToolInventoryItemInputSchema = z.object({
  toolId: z.string().min(2).max(64),
  toolName: z.string().min(1).max(120),
  vendor: z.string().min(1).max(120),
  evidenceDate: IsoTimestampSchema.nullable().default(null),
  sourceRef: z.string().min(1).max(240).nullable().default(null),
  verifiableCapabilities: z.array(z.string().min(1).max(200)).default([]),
  knownGaps: z.array(z.string().min(1).max(200)).default([]),
  allowedNextSteps: z
    .array(
      z.enum([
        'manual_source_backfill',
        'readonly_version_compare',
        'request_explicit_authorization',
        'keep_pending_verification',
      ]),
    )
    .default(['manual_source_backfill', 'keep_pending_verification']),
  /**
   * Explicitly rejects any attempt to activate live connections via inventory registration.
   */
  attemptActivateConnection: z.boolean().default(false),
});

export const ToolVersionArtifactSchema = z.object({
  toolId: z.enum(['claude_code', 'cursor', 'agy', 'codex', 'grok_cli', 'other']),
  artifactKind: z.enum(['review_comment', 'code_change']),
  targetVersion: z.string().min(1).max(64),
  artifactSha256: Sha256HexSchema,
  summary: z.string().min(1).max(1000),
  observedAt: IsoTimestampSchema,
});

export const BuildMultiToolInventoryInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  actorId: ActorIdSchema,
  syntheticOnly: z.literal(true),
  tools: z.array(ExternalToolInventoryItemInputSchema).min(1),
  versionArtifacts: z.array(ToolVersionArtifactSchema).default([]),
  generatedAt: IsoTimestampSchema.optional(),
});

export const ManualToolEvidenceBackfillSchema = z.object({
  tenantId: TenantIdSchema,
  actorId: ActorIdSchema,
  toolId: z.string().min(2).max(64),
  evidenceDate: IsoTimestampSchema,
  sourceRef: z.string().min(3).max(240),
  verifiableCapabilities: z.array(z.string().min(1).max(200)).min(1),
  remainingGaps: z.array(z.string().min(1).max(200)).default([]),
});

export type ExternalToolInventoryItemInput = z.input<
  typeof ExternalToolInventoryItemInputSchema
>;
export type ToolVersionArtifact = z.infer<typeof ToolVersionArtifactSchema>;
export type BuildMultiToolInventoryInput = z.input<
  typeof BuildMultiToolInventoryInputSchema
>;
export type ManualToolEvidenceBackfill = z.infer<
  typeof ManualToolEvidenceBackfillSchema
>;

export interface MultiToolInventoryEntry {
  toolId: string;
  toolName: string;
  vendor: string;
  evidenceStatus: 'verified' | 'pending_verification';
  evidenceDate: string | null;
  sourceRef: string | null;
  verifiableCapabilities: string[];
  knownGaps: string[];
  allowedNextSteps: string[];
  connectionActivated: false;
  manualBackfillAllowed: true;
}

export interface ToolVersionComparisonRow {
  targetVersion: string;
  claudeCodeReviews: ToolVersionArtifact[];
  cursorChanges: ToolVersionArtifact[];
  versionAligned: boolean;
  mismatchReason: string | null;
  countsAsUserUtterance: false;
}

export interface MultiToolInventoryResult {
  usId: 'US-162';
  inventoryId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  syntheticOnly: true;
  inventoryOnly: true;
  connectionsActivatedCount: 0;
  executionCapabilitiesAddedCount: 0;
  delegationsInitiated: 0;
  externalChangesAndReviewsCountAsUserSpeech: false;
  userUtteranceCountDelta: 0;
  verifiedCount: number;
  pendingVerificationCount: number;
  entries: MultiToolInventoryEntry[];
  versionComparisons: ToolVersionComparisonRow[];
  l2Record: ExtendedLifecycleOptRecord;
  generatedAt: string;
}

export function buildMultiToolCapabilityInventory(
  rawInput: BuildMultiToolInventoryInput,
): MultiToolInventoryResult {
  const input = BuildMultiToolInventoryInputSchema.parse(rawInput);
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  for (const t of input.tools) {
    if (t.attemptActivateConnection) {
      throw new CapabilityDegradeDomainError(
        'INVENTORY_CONNECTION_ACTIVATION_FORBIDDEN',
        `Capability inventory for "${t.toolId}" is strictly inventory/backfill-only and MUST NEVER activate connections (US-162)`,
        403,
      );
    }
  }

  const entries: MultiToolInventoryEntry[] = input.tools
    .map((t): MultiToolInventoryEntry => {
      const hasEvidence =
        t.evidenceDate !== null &&
        t.sourceRef !== null &&
        t.verifiableCapabilities.length > 0;

      return {
        toolId: t.toolId,
        toolName: t.toolName,
        vendor: t.vendor,
        evidenceStatus: hasEvidence ? 'verified' : 'pending_verification',
        evidenceDate: t.evidenceDate,
        sourceRef: t.sourceRef,
        verifiableCapabilities: hasEvidence ? [...t.verifiableCapabilities] : [],
        knownGaps:
          t.knownGaps.length > 0
            ? [...t.knownGaps]
            : hasEvidence
              ? []
              : ['缺少可核来源证据，保留待核状态'],
        allowedNextSteps: Array.from(
          new Set(
            hasEvidence
              ? t.allowedNextSteps
              : ['manual_source_backfill', 'keep_pending_verification'],
          ),
        ),
        connectionActivated: false,
        manualBackfillAllowed: true,
      };
    })
    .sort((a, b) => a.toolId.localeCompare(b.toolId));

  // Version-aligned comparison of Claude Code reviews vs Cursor changes
  const byVersion = new Map<string, ToolVersionArtifact[]>();
  for (const art of input.versionArtifacts) {
    const list = byVersion.get(art.targetVersion) ?? [];
    list.push(art);
    byVersion.set(art.targetVersion, list);
  }

  const versionComparisons: ToolVersionComparisonRow[] = [...byVersion.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((targetVersion) => {
      const arts = byVersion.get(targetVersion)!;
      const claudeCodeReviews = arts.filter(
        (a) => a.toolId === 'claude_code' && a.artifactKind === 'review_comment',
      );
      const cursorChanges = arts.filter(
        (a) => a.toolId === 'cursor' && a.artifactKind === 'code_change',
      );
      const claudeShas = new Set(claudeCodeReviews.map((a) => a.artifactSha256));
      const cursorShas = new Set(cursorChanges.map((a) => a.artifactSha256));

      let versionAligned = false;
      let mismatchReason: string | null = null;
      if (claudeCodeReviews.length === 0 || cursorChanges.length === 0) {
        mismatchReason = '仅存在单侧工具记录，需补齐另一侧同版本摘要后再对照';
      } else {
        const sharedSha = [...claudeShas].some((s) => cursorShas.has(s));
        if (sharedSha) {
          versionAligned = true;
        } else {
          mismatchReason =
            'Claude Code 复核摘要与 Cursor 变更摘要 SHA-256 不一致，禁止跨版本合并';
        }
      }

      return {
        targetVersion,
        claudeCodeReviews,
        cursorChanges,
        versionAligned,
        mismatchReason,
        countsAsUserUtterance: false,
      };
    });

  const verifiedCount = entries.filter((e) => e.evidenceStatus === 'verified').length;
  const pendingVerificationCount = entries.filter(
    (e) => e.evidenceStatus === 'pending_verification',
  ).length;

  const inventoryId = deterministicId(
    'inv_mt',
    `${input.tenantId}:${input.projectId}:${entries.map((e) => e.toolId).join(',')}`,
  );

  const l2Record = ExtendedLifecycleOptRecordSchema.parse({
    recordId: deterministicId('l2_162', inventoryId),
    tenantId: input.tenantId,
    usId: 'US-162',
    category: 'l2_lifecycle',
    explicitOptIn: true,
    nonDestructive: true,
    auditSummary: `Multi-tool inventory: total=${entries.length}, verified=${verifiedCount}, pending=${pendingVerificationCount}, connectionsActivated=0`,
    recordedAt: generatedAt,
  });

  return {
    usId: 'US-162',
    inventoryId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    syntheticOnly: true,
    inventoryOnly: true,
    connectionsActivatedCount: 0,
    executionCapabilitiesAddedCount: 0,
    delegationsInitiated: 0,
    externalChangesAndReviewsCountAsUserSpeech: false,
    userUtteranceCountDelta: 0,
    verifiedCount,
    pendingVerificationCount,
    entries,
    versionComparisons,
    l2Record,
    generatedAt,
  };
}

export function applyManualToolEvidenceBackfill(
  inventory: MultiToolInventoryResult,
  rawBackfill: ManualToolEvidenceBackfill,
): MultiToolInventoryResult {
  const backfill = ManualToolEvidenceBackfillSchema.parse(rawBackfill);
  if (backfill.tenantId !== inventory.tenantId) {
    throw new CapabilityDegradeDomainError(
      'TENANT_MISMATCH',
      'Cannot backfill tool evidence across tenant boundary',
      403,
    );
  }

  let found = false;
  const nextEntries = inventory.entries.map((entry): MultiToolInventoryEntry => {
    if (entry.toolId !== backfill.toolId) return entry;
    found = true;
    return {
      ...entry,
      evidenceStatus: 'verified',
      evidenceDate: backfill.evidenceDate,
      sourceRef: backfill.sourceRef,
      verifiableCapabilities: [...backfill.verifiableCapabilities],
      knownGaps: [...backfill.remainingGaps],
      allowedNextSteps: ['readonly_version_compare', 'request_explicit_authorization'],
      connectionActivated: false,
      manualBackfillAllowed: true,
    };
  });

  if (!found) {
    throw new CapabilityDegradeDomainError(
      'TOOL_NOT_FOUND',
      `Tool "${backfill.toolId}" does not exist in inventory`,
      404,
    );
  }

  const verifiedCount = nextEntries.filter((e) => e.evidenceStatus === 'verified').length;
  const pendingVerificationCount = nextEntries.filter(
    (e) => e.evidenceStatus === 'pending_verification',
  ).length;

  return {
    ...inventory,
    verifiedCount,
    pendingVerificationCount,
    entries: nextEntries,
    connectionsActivatedCount: 0,
    executionCapabilitiesAddedCount: 0,
    delegationsInitiated: 0,
    userUtteranceCountDelta: 0,
    generatedAt: new Date().toISOString(),
  };
}

/* ==========================================================================
 * 3. Near-Quota Shared-Bucket Graceful Downgrade to Manual Mode (`US-157` · L2)
 * - Same (payerEntity, billingCycle, quotaBucketId) shares ONE bucket; ALL
 *   aliases merge consumption into the same bucket.
 * - Unknown quota blocks quota-dependent actions (fail-closed -> manual mode).
 * - Once near-quota or tightened:
 *     * Unsent non-essential actions dispatched = 0 (strictly held manual-only).
 *     * Already-in-flight actions keep exposure strictly LOCKED & settle truthfully.
 *     * Manual viewing NEVER triggers automatic retries or silent path switch.
 *     * Manual execution still requires original permission check!
 * - Recovery requires explicit preview showing budget & authorization deltas.
 * ========================================================================== */

export const SharedBucketAliasUsageSchema = z.object({
  aliasId: z.string().min(2).max(128),
  aliasLabel: z.string().min(1).max(120),
  consumedCents: z.number().int().nonnegative(),
  reservedInFlightCents: z.number().int().nonnegative().default(0),
});

export const InFlightActionExposureSchema = z.object({
  actionId: z.string().min(3).max(128),
  workItemId: z.string().min(3).max(128),
  aliasId: z.string().min(2).max(128),
  reservedExposureCents: z.number().int().nonnegative(),
  actualSettledCents: z.number().int().nonnegative().nullable().default(null),
  status: z.enum(['in_flight_locked', 'settled_truthfully']),
});

export const UnsentActionCandidateSchema = z.object({
  actionId: z.string().min(3).max(128),
  workItemId: z.string().min(3).max(128),
  title: z.string().min(1).max(200),
  essential: z.boolean().default(false),
  estimatedCostCents: z.number().int().nonnegative(),
  requiresQuota: z.boolean().default(true),
  originalPermissionGranted: z.boolean().default(true),
});

export const EvaluateQuotaDegradeInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  actorId: ActorIdSchema,
  payerEntity: z.string().min(1).max(120),
  billingCycle: z.string().min(4).max(32),
  quotaBucketId: z.string().min(3).max(128),
  currency: z.string().min(3).max(8).default('CNY'),
  thresholdSource: z.string().min(2).max(160),
  bucketLimitCents: z.number().int().positive().nullable(),
  /**
   * Remaining threshold percentage (e.g., 20 means <= 20% remaining triggers manual degrade).
   */
  nearQuotaRemainingPctThreshold: z.number().min(1).max(99).default(20),
  quotaKnown: z.boolean().default(true),
  tightenedManually: z.boolean().default(false),
  quotaUpdatedAt: IsoTimestampSchema,
  aliasUsages: z.array(SharedBucketAliasUsageSchema).min(1),
  inFlightActions: z.array(InFlightActionExposureSchema).default([]),
  unsentActions: z.array(UnsentActionCandidateSchema).default([]),
  syntheticOnly: z.literal(true),
  evaluatedAt: IsoTimestampSchema.optional(),
});

export type SharedBucketAliasUsage = z.infer<typeof SharedBucketAliasUsageSchema>;
export type InFlightActionExposure = z.infer<typeof InFlightActionExposureSchema>;
export type UnsentActionCandidate = z.infer<typeof UnsentActionCandidateSchema>;
export type EvaluateQuotaDegradeInput = z.input<
  typeof EvaluateQuotaDegradeInputSchema
>;

export interface AffectedWorkDecision {
  actionId: string;
  workItemId: string;
  title: string;
  essential: boolean;
  disposition: 'held_manual_only' | 'blocked_quota_unknown' | 'eligible_normal_dispatch';
  dispatched: boolean;
  reason: string;
  manualPathRequiresOriginalPermission: true;
}

export interface QuotaDegradeEvaluationResult {
  usId: 'US-157';
  evaluationId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  payerEntity: string;
  billingCycle: string;
  quotaBucketId: string;
  currency: string;
  syntheticOnly: true;
  thresholdSource: string;
  quotaUpdatedAt: string;
  quotaKnown: boolean;
  allAliasesMergedIntoSharedBucket: true;
  mergedAliasIds: string[];
  bucketLimitCents: number | null;
  mergedConsumedCents: number;
  inFlightExposureLockedCents: number;
  knownRemainingCents: number | null;
  remainingRatioPct: number | null;
  mode: 'normal' | 'manual_degraded';
  degradeTriggerReason:
    | 'none'
    | 'quota_unknown_fail_closed'
    | 'near_quota_threshold_reached'
    | 'manually_tightened';
  quotaUnknownBlockedDependentActions: boolean;
  unsentActionsDispatched: number;
  unsentNonEssentialDispatched: number;
  inFlightExposureRemainsLocked: true;
  inFlightExposureReleasedPrematurely: false;
  manualViewAutoRetriesTriggered: 0;
  silentPathSwitchTriggered: false;
  manualPathRequiresOriginalPermission: true;
  inFlightLedger: InFlightActionExposure[];
  affectedWorkItems: AffectedWorkDecision[];
  l2Record: ExtendedLifecycleOptRecord;
  evaluatedAt: string;
}

export interface ManualDegradeViewResult {
  evaluationId: string;
  quotaBucketId: string;
  mode: 'normal' | 'manual_degraded';
  thresholdSource: string;
  knownRemainingCents: number | null;
  quotaUpdatedAt: string;
  inFlightExposureLockedCents: number;
  heldManualActionCount: number;
  autoRetriesTriggered: 0;
  silentPathSwitchTriggered: false;
  newCallsInitiated: 0;
  viewedByActorId: string;
  viewedAt: string;
}

export interface ManualPathExecutionResult {
  actionId: string;
  workItemId: string;
  actorId: string;
  executionMode: 'manual_single_step';
  originalPermissionVerified: true;
  silentPathSwitchTriggered: false;
  autoRetriesTriggered: 0;
  executedAt: string;
}

export interface QuotaRecoveryPreviewInput {
  proposedBucketLimitCents: number | null;
  proposedQuotaKnown: boolean;
  authorizationChanges: string[];
  explicitRecoveryConfirmed: boolean;
}

export interface QuotaRecoveryPreviewResult {
  evaluationId: string;
  quotaBucketId: string;
  previousMode: 'normal' | 'manual_degraded';
  nextMode: 'normal' | 'manual_degraded';
  previousBucketLimitCents: number | null;
  proposedBucketLimitCents: number | null;
  budgetDeltaCents: number | null;
  inFlightExposureStillLockedCents: number;
  authorizationChanges: string[];
  requiresExplicitRecoveryApproval: true;
  recoveryApplied: boolean;
  blockedReason: string | null;
  previewedAt: string;
}

export function evaluateNearQuotaManualDegrade(
  rawInput: EvaluateQuotaDegradeInput,
): QuotaDegradeEvaluationResult {
  const input = EvaluateQuotaDegradeInputSchema.parse(rawInput);
  const evaluatedAt = input.evaluatedAt ?? new Date().toISOString();

  // Merge ALL aliases under the same (payerEntity, billingCycle, quotaBucketId)
  const mergedAliasIds = Array.from(
    new Set(input.aliasUsages.map((a) => a.aliasId)),
  ).sort((a, b) => a.localeCompare(b));

  const mergedConsumedCents = input.aliasUsages.reduce(
    (sum, a) => sum + a.consumedCents,
    0,
  );
  const aliasReservedCents = input.aliasUsages.reduce(
    (sum, a) => sum + a.reservedInFlightCents,
    0,
  );
  const explicitInFlightLockedCents = input.inFlightActions.reduce(
    (sum, act) => sum + act.reservedExposureCents,
    0,
  );
  // Locked exposure is the max of explicit in-flight action reservations and alias-reported in-flight reserves
  const inFlightExposureLockedCents = Math.max(
    explicitInFlightLockedCents,
    aliasReservedCents,
  );

  const isQuotaKnown = input.quotaKnown && input.bucketLimitCents !== null;
  const knownRemainingCents =
    isQuotaKnown && input.bucketLimitCents !== null
      ? Math.max(
          0,
          input.bucketLimitCents - mergedConsumedCents - inFlightExposureLockedCents,
        )
      : null;

  const remainingRatioPct =
    isQuotaKnown && input.bucketLimitCents !== null && knownRemainingCents !== null
      ? Number(((knownRemainingCents / input.bucketLimitCents) * 100).toFixed(2))
      : null;

  let mode: 'normal' | 'manual_degraded' = 'normal';
  let degradeTriggerReason: QuotaDegradeEvaluationResult['degradeTriggerReason'] =
    'none';

  if (!isQuotaKnown) {
    mode = 'manual_degraded';
    degradeTriggerReason = 'quota_unknown_fail_closed';
  } else if (input.tightenedManually) {
    mode = 'manual_degraded';
    degradeTriggerReason = 'manually_tightened';
  } else if (
    remainingRatioPct !== null &&
    remainingRatioPct <= input.nearQuotaRemainingPctThreshold
  ) {
    mode = 'manual_degraded';
    degradeTriggerReason = 'near_quota_threshold_reached';
  }

  // Decide fate of every unsent action:
  // Once tightened / near-quota / quota-unknown -> unsent non-essential actions = 0 dispatched!
  // Under quota_unknown_fail_closed -> ALL quota-dependent actions blocked (0 dispatched)!
  const affectedWorkItems: AffectedWorkDecision[] = input.unsentActions.map((act) => {
    if (!isQuotaKnown && act.requiresQuota) {
      return {
        actionId: act.actionId,
        workItemId: act.workItemId,
        title: act.title,
        essential: act.essential,
        disposition: 'blocked_quota_unknown',
        dispatched: false,
        reason: '共享额度未知，按 fail-closed 阻断依赖额度的未发调用',
        manualPathRequiresOriginalPermission: true,
      };
    }

    if (mode === 'manual_degraded') {
      // Once tightened or near-quota, unsent actions are held manual-only (0 auto-dispatched)
      return {
        actionId: act.actionId,
        workItemId: act.workItemId,
        title: act.title,
        essential: act.essential,
        disposition: 'held_manual_only',
        dispatched: false,
        reason:
          degradeTriggerReason === 'manually_tightened'
            ? '已手动收紧额度：未发动作转为手动待审（未发派发为 0）'
            : `共享桶剩余 ${remainingRatioPct}% <= 阈值 ${input.nearQuotaRemainingPctThreshold}%：非必要及未发任务已降级为手动模式`,
        manualPathRequiresOriginalPermission: true,
      };
    }

    return {
      actionId: act.actionId,
      workItemId: act.workItemId,
      title: act.title,
      essential: act.essential,
      disposition: 'eligible_normal_dispatch',
      dispatched: true,
      reason: '共享额度充足，允许正常派发',
      manualPathRequiresOriginalPermission: true,
    };
  });

  const unsentActionsDispatched = affectedWorkItems.filter((a) => a.dispatched).length;
  const unsentNonEssentialDispatched = affectedWorkItems.filter(
    (a) => a.dispatched && !a.essential,
  ).length;

  const evaluationId = deterministicId(
    'qdeg',
    `${input.tenantId}:${input.payerEntity}:${input.billingCycle}:${input.quotaBucketId}:${evaluatedAt}`,
  );

  const l2Record = ExtendedLifecycleOptRecordSchema.parse({
    recordId: deterministicId('l2_157', evaluationId),
    tenantId: input.tenantId,
    usId: 'US-157',
    category: 'l2_lifecycle',
    explicitOptIn: true,
    nonDestructive: true,
    auditSummary: `Shared bucket ${input.quotaBucketId} (${mergedAliasIds.length} aliases): mode=${mode}, reason=${degradeTriggerReason}, unsentDispatched=${unsentActionsDispatched}, inFlightLocked=${inFlightExposureLockedCents}`,
    recordedAt: evaluatedAt,
  });

  return {
    usId: 'US-157',
    evaluationId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    payerEntity: input.payerEntity,
    billingCycle: input.billingCycle,
    quotaBucketId: input.quotaBucketId,
    currency: input.currency.toUpperCase(),
    syntheticOnly: true,
    thresholdSource: input.thresholdSource,
    quotaUpdatedAt: input.quotaUpdatedAt,
    quotaKnown: isQuotaKnown,
    allAliasesMergedIntoSharedBucket: true,
    mergedAliasIds,
    bucketLimitCents: input.bucketLimitCents,
    mergedConsumedCents,
    inFlightExposureLockedCents,
    knownRemainingCents,
    remainingRatioPct,
    mode,
    degradeTriggerReason,
    quotaUnknownBlockedDependentActions: !isQuotaKnown,
    unsentActionsDispatched,
    unsentNonEssentialDispatched,
    inFlightExposureRemainsLocked: true,
    inFlightExposureReleasedPrematurely: false,
    manualViewAutoRetriesTriggered: 0,
    silentPathSwitchTriggered: false,
    manualPathRequiresOriginalPermission: true,
    inFlightLedger: input.inFlightActions.map((a) => ({ ...a })),
    affectedWorkItems,
    l2Record,
    evaluatedAt,
  };
}

/**
 * Pure read-only manual viewing: NEVER triggers automatic retries, NEVER switches
 * channels silently, NEVER initiates new model calls!
 */
export function inspectManualDegradeView(
  evaluation: QuotaDegradeEvaluationResult,
  actorId: string,
): ManualDegradeViewResult {
  return {
    evaluationId: evaluation.evaluationId,
    quotaBucketId: evaluation.quotaBucketId,
    mode: evaluation.mode,
    thresholdSource: evaluation.thresholdSource,
    knownRemainingCents: evaluation.knownRemainingCents,
    quotaUpdatedAt: evaluation.quotaUpdatedAt,
    inFlightExposureLockedCents: evaluation.inFlightExposureLockedCents,
    heldManualActionCount: evaluation.affectedWorkItems.filter((a) => !a.dispatched).length,
    autoRetriesTriggered: 0,
    silentPathSwitchTriggered: false,
    newCallsInitiated: 0,
    viewedByActorId: actorId,
    viewedAt: new Date().toISOString(),
  };
}

/**
 * Executing a held action manually STILL enforces original permission check
 * and NEVER triggers silent path switch or auto retries.
 */
export function executeManualDegradedAction(params: {
  evaluation: QuotaDegradeEvaluationResult;
  actionId: string;
  actorId: string;
  originalPermissionGranted: boolean;
  attemptSilentPathSwitch?: boolean;
}): ManualPathExecutionResult {
  if (params.attemptSilentPathSwitch) {
    throw new CapabilityDegradeDomainError(
      'SILENT_PATH_SWITCH_FORBIDDEN',
      'Manual degraded mode strictly forbids silent path switching to another channel',
      403,
    );
  }
  if (!params.originalPermissionGranted) {
    throw new CapabilityDegradeDomainError(
      'MANUAL_PERMISSION_REQUIRED',
      'Manual fallback path STILL requires original action authorization (US-157)',
      403,
    );
  }
  const target = params.evaluation.affectedWorkItems.find(
    (a) => a.actionId === params.actionId,
  );
  if (!target) {
    throw new CapabilityDegradeDomainError(
      'ACTION_NOT_FOUND',
      `Action "${params.actionId}" not found in degraded work queue`,
      404,
    );
  }
  return {
    actionId: target.actionId,
    workItemId: target.workItemId,
    actorId: params.actorId,
    executionMode: 'manual_single_step',
    originalPermissionVerified: true,
    silentPathSwitchTriggered: false,
    autoRetriesTriggered: 0,
    executedAt: new Date().toISOString(),
  };
}

/**
 * Recovery preview before lifting manual degrade:
 * Displays explicit budget delta + authorization changes; never recovers silently
 * without `explicitRecoveryConfirmed: true` AND known sufficient quota.
 */
export function previewOrApplyQuotaRecovery(
  evaluation: QuotaDegradeEvaluationResult,
  rawRecovery: QuotaRecoveryPreviewInput,
): QuotaRecoveryPreviewResult {
  const budgetDeltaCents =
    evaluation.bucketLimitCents !== null &&
    rawRecovery.proposedBucketLimitCents !== null
      ? rawRecovery.proposedBucketLimitCents - evaluation.bucketLimitCents
      : null;

  const totalCommitted =
    evaluation.mergedConsumedCents + evaluation.inFlightExposureLockedCents;
  const hasSufficientKnownHeadroom =
    rawRecovery.proposedQuotaKnown &&
    rawRecovery.proposedBucketLimitCents !== null &&
    rawRecovery.proposedBucketLimitCents > totalCommitted;

  let recoveryApplied = false;
  let nextMode: 'normal' | 'manual_degraded' = evaluation.mode;
  let blockedReason: string | null = null;

  if (!rawRecovery.explicitRecoveryConfirmed) {
    blockedReason = '仅预览预算与授权变化，恢复自动派发前必须经人工显式确认';
  } else if (!hasSufficientKnownHeadroom) {
    blockedReason = '拟恢复额度未知或仍低于已用+在途锁定敞口，禁止解除手动降级';
  } else {
    recoveryApplied = true;
    nextMode = 'normal';
  }

  return {
    evaluationId: evaluation.evaluationId,
    quotaBucketId: evaluation.quotaBucketId,
    previousMode: evaluation.mode,
    nextMode,
    previousBucketLimitCents: evaluation.bucketLimitCents,
    proposedBucketLimitCents: rawRecovery.proposedBucketLimitCents,
    budgetDeltaCents,
    inFlightExposureStillLockedCents: evaluation.inFlightExposureLockedCents,
    authorizationChanges: [...rawRecovery.authorizationChanges],
    requiresExplicitRecoveryApproval: true,
    recoveryApplied,
    blockedReason,
    previewedAt: new Date().toISOString(),
  };
}

/* ==========================================================================
 * Stateful Tenant-Isolated Capability & Degrade Service
 * ========================================================================== */

export class CapabilityDegradeService {
  private readonly versionByTenant = new Map<string, number>();
  private readonly grokRunsByTenant = new Map<string, GrokSeparationResult[]>();
  private readonly inventoryByTenant = new Map<string, MultiToolInventoryResult>();
  private readonly quotaEvalsByTenant = new Map<
    string,
    QuotaDegradeEvaluationResult[]
  >();

  getTenantVersion(tenantId: string): number {
    return this.versionByTenant.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.versionByTenant.set(tenantId, next);
    return next;
  }

  runGrokSeparation(input: GrokSeparationInput): {
    result: GrokSeparationResult;
    version: number;
  } {
    const result = separateGrokAccountingAndCapabilities(input);
    const list = this.grokRunsByTenant.get(result.tenantId) ?? [];
    list.push(result);
    this.grokRunsByTenant.set(result.tenantId, list);
    const version = this.bumpTenantVersion(result.tenantId);
    return { result, version };
  }

  registerMultiToolInventory(input: BuildMultiToolInventoryInput): {
    result: MultiToolInventoryResult;
    version: number;
  } {
    const result = buildMultiToolCapabilityInventory(input);
    this.inventoryByTenant.set(result.tenantId, result);
    const version = this.bumpTenantVersion(result.tenantId);
    return { result, version };
  }

  backfillToolEvidence(input: ManualToolEvidenceBackfill): {
    result: MultiToolInventoryResult;
    version: number;
  } {
    const existing = this.inventoryByTenant.get(input.tenantId);
    if (!existing) {
      throw new CapabilityDegradeDomainError(
        'INVENTORY_NOT_INITIALIZED',
        'Multi-tool capability inventory must be registered before manual backfill',
        404,
      );
    }
    const updated = applyManualToolEvidenceBackfill(existing, input);
    this.inventoryByTenant.set(input.tenantId, updated);
    const version = this.bumpTenantVersion(input.tenantId);
    return { result: updated, version };
  }

  evaluateQuotaDegrade(input: EvaluateQuotaDegradeInput): {
    result: QuotaDegradeEvaluationResult;
    version: number;
  } {
    const result = evaluateNearQuotaManualDegrade(input);
    const list = this.quotaEvalsByTenant.get(result.tenantId) ?? [];
    list.push(result);
    this.quotaEvalsByTenant.set(result.tenantId, list);
    const version = this.bumpTenantVersion(result.tenantId);
    return { result, version };
  }

  getLatestQuotaEvaluation(tenantId: string): QuotaDegradeEvaluationResult | null {
    const list = this.quotaEvalsByTenant.get(tenantId);
    if (!list || list.length === 0) return null;
    return list[list.length - 1] ?? null;
  }

  getQuotaEvaluationById(
    tenantId: string,
    evaluationId: string,
  ): QuotaDegradeEvaluationResult | null {
    const list = this.quotaEvalsByTenant.get(tenantId) ?? [];
    return list.find((e) => e.evaluationId === evaluationId) ?? null;
  }

  listGrokRuns(tenantId: string): GrokSeparationResult[] {
    return [...(this.grokRunsByTenant.get(tenantId) ?? [])];
  }

  getInventory(tenantId: string): MultiToolInventoryResult | null {
    return this.inventoryByTenant.get(tenantId) ?? null;
  }

  listQuotaEvaluations(tenantId: string): QuotaDegradeEvaluationResult[] {
    return [...(this.quotaEvalsByTenant.get(tenantId) ?? [])];
  }
}

declare global {
  var __opcorbitCapabilityDegradeService: CapabilityDegradeService | undefined;
}

export function getCapabilityDegradeService(): CapabilityDegradeService {
  if (!globalThis.__opcorbitCapabilityDegradeService) {
    globalThis.__opcorbitCapabilityDegradeService = new CapabilityDegradeService();
  }
  return globalThis.__opcorbitCapabilityDegradeService;
}

export function resetCapabilityDegradeService(): CapabilityDegradeService {
  const fresh = new CapabilityDegradeService();
  globalThis.__opcorbitCapabilityDegradeService = fresh;
  return fresh;
}
