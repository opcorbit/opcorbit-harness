/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B2 Access Domain Service & Real-Time Tool Access Intersection Evaluator.
 *
 * Guarantees:
 * - Partitioned `permissionRevision` optimistic locking (never overwrites role/model/knowledge).
 * - Four-layer intersection: Subject Authorization ∩ Project Policy ∩ Bot Allowed Scope ∩ Single-Action Confirmation.
 * - Deny ALWAYS wins (`deny` overrides `confirm`/`allow` even when a confirmation token is presented).
 * - `confirm` authorizes strictly the single confirmed action (atomic single-use consumption).
 * - Toggling skills and structure-only bot copies NEVER expand grants (`addedGrantIds === []`).
 * - Immutable metadata-only audit log for both permission mutations and real-time 403/404 denials (`B10-denied`).
 */

import {
  wb30Err,
  wb30Ok,
  type GetBotAccessAuditResult,
  type GetBotAccessResult,
  type PatchBotAccessCmd,
  type PatchBotAccessResult,
  type Wb30AccessAuditEntry,
  type Wb30ActorContext,
  type Wb30BotSkillAccess,
  type Wb30BotToolAccess,
  type Wb30ErrorCode,
  type Wb30ErrorHttpStatus,
  type Wb30Result,
  type Wb30Space,
  type Wb30ToolAccessMode,
} from '../core/contracts.ts';
import {
  executeIdempotentCommand,
  sanitizeWb30AuditMetadata,
  type Wb30AuthorizeFn,
} from '../core/idempotency.ts';
import type {
  AuditPort,
  BotPolicyPort,
  ClockPort,
  OperationStorePort,
  OutboxPort,
  TransactionRunnerPort,
  Wb30TransactionContext,
} from '../core/ports.ts';
import {
  WB30_FORBIDDEN_KEYS,
  isValidWb30Identifier,
  parseSpace,
  sha256Hex,
} from '../core/schema.ts';
import {
  allowedModesForCeiling,
  computeAddedGrantIds,
  computeEffectiveGrantIds,
  computeEffectiveIntersection,
  deduplicateWb30Spaces,
  defaultSpaceGrantId,
  formatAccessAuditSummary,
  intersectToolAccessModes,
  isWriterRole,
  normalizeToolAccessMode,
  sameWb30Space,
  wb30SpaceKey,
  type AccessDeniedLayer,
} from './policy.ts';
import {
  InMemoryAccessStore,
  type AccessAuditEventKind,
  type AccessSkillRecord,
  type AccessStorePort,
  type AccessToolRecord,
  type BotAccessRecord,
  type ProjectPolicyRecord,
  type StoredAccessAuditEntry,
  type SubjectPolicyRecord,
} from './store.ts';
import {
  assertAccessPayloadSafe,
  parseActionConfirmation,
  parsePatchBotAccessInput,
  type Wb30ActionConfirmation,
} from './validation.ts';

// ---------------------------------------------------------------------------
// Public DTO Views (Strictly Assignable to Frozen I0 Contracts)
// ---------------------------------------------------------------------------

export type AccessSkillView = Wb30BotSkillAccess &
  Readonly<{
    id: string;
    label: string;
    description: string;
  }>;

export type AccessToolView = Wb30BotToolAccess &
  Readonly<{
    id: string;
    label: string;
    description: string;
    configuredMode: Wb30ToolAccessMode;
  }>;

export type AccessViewResult = Omit<GetBotAccessResult, 'skills' | 'tools'> &
  Readonly<{
    skills: readonly AccessSkillView[];
    tools: readonly AccessToolView[];
  }>;

export type AccessPatchResult = PatchBotAccessResult &
  Readonly<{
    auditId: string;
    effectiveGrantIds: readonly string[];
    addedGrantIds: readonly string[];
  }>;

export type AccessAuditEntryView = Wb30AccessAuditEntry &
  Readonly<{
    actor: string;
    revision: string;
    eventKind: AccessAuditEventKind;
    summary: string;
    outcome: 'committed' | 'denied';
    httpStatus: number;
    errorCode: Wb30ErrorCode | null;
    toolId: string | null;
    actionName: string | null;
    space: Wb30Space;
  }>;

export type AccessAuditResult = Omit<GetBotAccessAuditResult, 'entries'> &
  Readonly<{
    entries: readonly AccessAuditEntryView[];
  }>;

export type CopyBotAccessResult = Readonly<{
  botId: string;
  sourceBotId: string;
  permissionRevision: string;
  effectiveGrantIds: readonly string[];
  addedGrantIds: readonly string[];
  copiedGrantsCount: 0;
}>;

export type EffectiveToolAccessDecision = Readonly<{
  allowed: true;
  botId: string;
  toolId: string;
  space: Wb30Space;
  effectiveMode: 'allow' | 'confirm';
  permissionRevision: string;
  effectiveGrantIds: readonly string[];
  confirmationConsumed: boolean;
  confirmationId: string | null;
  actionId: string | null;
  layers: Readonly<{
    subjectMode: Wb30ToolAccessMode;
    projectPolicyMode: Wb30ToolAccessMode;
    botMode: Wb30ToolAccessMode;
  }>;
}>;

export type AccessEvaluationCallContext = Readonly<{
  actor: Wb30ActorContext;
  space: Wb30Space;
  operationId?: string;
  actionName?: string;
  targetResourceId?: string;
}>;

export type StandaloneToolAccessEvaluationContext = AccessEvaluationCallContext &
  Readonly<{
    /** Bound AccessService instance (preferred for live A1/A3 runtime checks). */
    service?: AccessService;
    /** Optional direct ports when invoking standalone without `service`. */
    store?: AccessStorePort;
    authorize?: Wb30AuthorizeFn;
    auditStore?: AuditPort;
    clock?: ClockPort;
    transactionRunner?: TransactionRunnerPort;
    botPolicyPort?: BotPolicyPort;
    /** Optional inline policy snapshots for pure/stateless unit checks. */
    subjectToolModes?: Readonly<Record<string, Wb30ToolAccessMode>>;
    projectToolModes?: Readonly<Record<string, Wb30ToolAccessMode>>;
    botToolModes?: Readonly<Record<string, Wb30ToolAccessMode>>;
    botToolCeilingModes?: Readonly<Record<string, Wb30ToolAccessMode>>;
    requiresWriteRole?: boolean;
    permissionRevision?: string;
    effectiveGrantIds?: readonly string[];
  }>;

export interface AccessServicePorts {
  readonly authorize: Wb30AuthorizeFn;
  readonly operationStore: OperationStorePort;
  readonly auditStore: AuditPort;
  readonly outboxStore: OutboxPort;
  readonly clock: ClockPort;
  readonly transactionRunner: TransactionRunnerPort;
  readonly store?: AccessStorePort;
  /** Optional A4 BotPolicyPort to cross-check bot lifecycle/visibility on live tool execution. */
  readonly botPolicyPort?: BotPolicyPort;
}

export interface AccessService {
  readonly store: AccessStorePort;

  getBotAccess(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<AccessViewResult>>;

  patchBotAccess(
    actor: Wb30ActorContext,
    cmd: PatchBotAccessCmd | Readonly<Record<string, unknown>>,
    routeBotId?: string,
  ): Promise<Wb30Result<AccessPatchResult>>;

  getBotAccessAudit(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<AccessAuditResult>>;

  /**
   * Real-time 4-layer permission intersection check invoked before EVERY A1/A3 tool execution
   * or project artifact save. Records an immutable sanitized denial audit on every 403/404.
   */
  evaluateEffectiveToolAccess(
    ctx: AccessEvaluationCallContext,
    botId: string,
    toolId: string,
    actionConfirmation?: Wb30ActionConfirmation | null,
  ): Promise<Wb30Result<EffectiveToolAccessDecision>>;

  /**
   * Structure-only copy helper for Wave A4 / I-B integration: copies catalog definitions
   * with all skills disabled, all tools denied, empty locations, and strictly 0 copied grants.
   */
  copyBotAccessStructureOnly(
    actor: Wb30ActorContext,
    input: Readonly<{
      sourceBotId: string;
      targetBotId: string;
      targetOwnerActorId?: string;
    }>,
  ): Promise<Wb30Result<CopyBotAccessResult>>;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function nextPermissionRevision(
  currentRevision: string,
  nextVersion: number,
): string {
  const match = /^([a-zA-Z0-9._:-]+-v)\d+$/.exec(currentRevision);
  if (match && match[1]) {
    return `${match[1]}${nextVersion}`;
  }
  return `perm-v${nextVersion}`;
}

function readToolModeFromRecord(
  record: Readonly<Record<string, Wb30ToolAccessMode>> | undefined | null,
  toolId: string,
): Wb30ToolAccessMode | undefined {
  if (!record || !Object.hasOwn(record, toolId)) {
    return undefined;
  }
  return record[toolId];
}

function projectPolicyModeForBot(
  policy: ProjectPolicyRecord | null,
  botId: string,
  toolId: string,
): Wb30ToolAccessMode {
  if (!policy) {
    return 'deny';
  }
  if (policy.allowedBotIds !== null && !policy.allowedBotIds.includes(botId)) {
    return 'deny';
  }
  return normalizeToolAccessMode(readToolModeFromRecord(policy.toolModes, toolId));
}

function subjectPolicyModeForTool(
  policy: SubjectPolicyRecord | null,
  toolId: string,
): Wb30ToolAccessMode {
  if (!policy) {
    return 'deny';
  }
  return normalizeToolAccessMode(readToolModeFromRecord(policy.toolModes, toolId));
}

function intersectOptionalGrantLists(
  lists: readonly (readonly string[] | null)[],
): readonly string[] | null {
  const nonNull = lists.filter(
    (list): list is readonly string[] => list !== null,
  );
  if (nonNull.length === 0) {
    return null;
  }
  let acc = new Set(nonNull[0]);
  for (let i = 1; i < nonNull.length; i += 1) {
    const next = new Set(nonNull[i]);
    acc = new Set([...acc].filter((id) => next.has(id)));
  }
  return Object.freeze([...acc].sort());
}

function snapshotAccessStateForAudit(
  bot: BotAccessRecord,
  effectiveTools: readonly Readonly<{ toolId: string; mode: Wb30ToolAccessMode }>[],
  effectiveGrantIds: readonly string[],
  extra?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return sanitizeWb30AuditMetadata({
    permissionRevision: bot.permissionRevision,
    skills: bot.skills.map((s) => ({ skillId: s.skillId, enabled: s.enabled })),
    tools: bot.tools.map((t) => ({
      toolId: t.toolId,
      configuredMode: t.mode,
      effectiveMode:
        effectiveTools.find((e) => e.toolId === t.toolId)?.mode ?? 'deny',
    })),
    locations: bot.locations.map((loc) => wb30SpaceKey(loc)),
    effectiveGrantIds: [...effectiveGrantIds],
    ...(extra ?? {}),
  });
}

function toAuditEntryView(entry: StoredAccessAuditEntry): AccessAuditEntryView {
  return Object.freeze({
    auditId: entry.auditId,
    actorId: entry.actorId,
    actor: entry.actorId,
    at: entry.at,
    before: entry.before,
    after: entry.after,
    permissionRevision: entry.permissionRevision,
    revision: entry.permissionRevision,
    eventKind: entry.eventKind,
    summary: entry.summary,
    outcome: entry.outcome,
    httpStatus: entry.httpStatus,
    errorCode: entry.errorCode,
    toolId: entry.toolId,
    actionName: entry.actionName,
    space: entry.space,
  });
}

// ---------------------------------------------------------------------------
// Service Implementation
// ---------------------------------------------------------------------------

export function createAccessService(ports: AccessServicePorts): AccessService {
  const store = ports.store ?? new InMemoryAccessStore();
  const {
    authorize,
    operationStore,
    auditStore,
    outboxStore,
    clock,
    transactionRunner,
    botPolicyPort,
  } = ports;

  let auditSequence = 0;

  function nextAuditId(prefix: string, seed: string): string {
    auditSequence += 1;
    return `${prefix}_${sha256Hex(`${seed}:${auditSequence}:${clock.nowIso()}`).slice(0, 24)}`;
  }

  async function resolveAuthorizedLocations(
    actor: Wb30ActorContext,
    bot: BotAccessRecord,
  ): Promise<readonly Wb30Space[]> {
    const visible: Wb30Space[] = [];
    for (const loc of bot.locations) {
      if (loc.kind === 'personal') {
        if (bot.ownerActorId === actor.actorId) {
          const auth = await authorize(actor, loc);
          if (auth.ok) {
            visible.push(loc);
          }
        }
      } else {
        const auth = await authorize(actor, loc);
        if (auth.ok) {
          visible.push(loc);
        }
      }
    }
    return deduplicateWb30Spaces(visible);
  }

  async function evaluateBotProjectionInSpaces(
    actor: Wb30ActorContext,
    bot: BotAccessRecord,
    evaluationSpaces: readonly Wb30Space[],
    authorizedLocations: readonly Wb30Space[],
    tx?: Wb30TransactionContext,
  ): Promise<{
    readonly tools: readonly AccessToolView[];
    readonly effectiveGrantIds: readonly string[];
  }> {
    const subjectPolicies: (SubjectPolicyRecord | null)[] = [];
    const projectPolicies: (ProjectPolicyRecord | null)[] = [];

    for (const space of evaluationSpaces) {
      subjectPolicies.push(
        await store.getSubjectPolicy(actor.tenantId, actor.actorId, space, tx),
      );
      projectPolicies.push(
        await store.getProjectPolicy(actor.tenantId, space, tx),
      );
    }

    const toolViews: AccessToolView[] = [];
    const grantTools: {
      toolId: string;
      grantId: string;
      effectiveMode: Wb30ToolAccessMode;
    }[] = [];

    for (const tool of bot.tools) {
      if (evaluationSpaces.length === 0) {
        // Structure-only bot with zero authorized spaces -> fail-closed deny.
        toolViews.push(
          Object.freeze({
            toolId: tool.toolId,
            id: tool.toolId,
            label: tool.label,
            description: tool.description,
            mode: 'deny' as const,
            configuredMode: tool.mode,
            allowedModes: allowedModesForCeiling('deny'),
          }),
        );
        grantTools.push({
          toolId: tool.toolId,
          grantId: tool.grantId,
          effectiveMode: 'deny',
        });
        continue;
      }

      const perSpaceModes: Wb30ToolAccessMode[] = [];
      const perSpaceCeilings: Wb30ToolAccessMode[] = [];

      for (let i = 0; i < evaluationSpaces.length; i += 1) {
        const sp = subjectPolicies[i] ?? null;
        const pp = projectPolicies[i] ?? null;
        const evalRes = computeEffectiveIntersection({
          actorRole: actor.role,
          requiresWriteRole: tool.requiresWriteRole,
          subjectToolMode: subjectPolicyModeForTool(sp, tool.toolId),
          projectPolicyMode: projectPolicyModeForBot(pp, bot.botId, tool.toolId),
          botToolMode: tool.mode,
          botCeilingMode: tool.ceilingMode,
        });
        perSpaceModes.push(evalRes.effectiveMode);
        perSpaceCeilings.push(evalRes.policyCeiling);
      }

      const effectiveMode = intersectToolAccessModes(perSpaceModes);
      const effectiveCeiling = intersectToolAccessModes(perSpaceCeilings);

      toolViews.push(
        Object.freeze({
          toolId: tool.toolId,
          id: tool.toolId,
          label: tool.label,
          description: tool.description,
          mode: effectiveMode,
          configuredMode: tool.mode,
          allowedModes: allowedModesForCeiling(effectiveCeiling),
        }),
      );
      grantTools.push({
        toolId: tool.toolId,
        grantId: tool.grantId,
        effectiveMode,
      });
    }

    const effectiveGrantIds =
      evaluationSpaces.length === 0
        ? Object.freeze([])
        : computeEffectiveGrantIds({
            baseGrantIds: bot.baseGrantIds,
            authorizedLocations:
              evaluationSpaces.length === 1 && evaluationSpaces[0]
                ? authorizedLocations.filter((loc) =>
                    sameWb30Space(loc, evaluationSpaces[0]!),
                  )
                : authorizedLocations,
            effectiveTools: grantTools,
            subjectGrantIds: intersectOptionalGrantLists(
              subjectPolicies.map((p) => p?.grantIds ?? null),
            ),
            projectGrantIds: intersectOptionalGrantLists(
              projectPolicies.map((p) => p?.grantIds ?? null),
            ),
          });

    return {
      tools: Object.freeze(toolViews),
      effectiveGrantIds,
    };
  }

  async function recordToolAccessDenialAudit(params: {
    actor: Wb30ActorContext;
    space: Wb30Space;
    bot: BotAccessRecord | null;
    botId: string;
    toolId: string;
    operationId: string;
    actionName: string;
    targetResourceId?: string;
    httpStatus: Wb30ErrorHttpStatus;
    errorCode: Wb30ErrorCode;
    effectiveMode: Wb30ToolAccessMode;
    deniedByLayers: readonly AccessDeniedLayer[];
    reason: string;
    summary: string;
  }): Promise<string> {
    const now = clock.nowIso();
    const auditId = nextAuditId(
      'aud_deny',
      `${params.actor.tenantId}:${params.actor.actorId}:${params.botId}:${params.toolId}:${params.operationId}:${params.errorCode}`,
    );
    const permissionRevision = params.bot?.permissionRevision ?? 'unassigned';
    const metadata = sanitizeWb30AuditMetadata({
      botId: params.botId,
      toolId: params.toolId,
      actionName: params.actionName,
      effectiveMode: params.effectiveMode,
      deniedByLayers: [...params.deniedByLayers],
      reason: params.reason,
      httpStatus: params.httpStatus,
      deniedHttpStatus: params.httpStatus,
      permissionRevision,
      ...(params.space.kind === 'project'
        ? { deniedProjectId: params.space.projectId }
        : {}),
      ...(params.targetResourceId !== undefined
        ? { targetResourceId: params.targetResourceId }
        : {}),
    });

    try {
      await auditStore.append({
        auditId,
        tenantId: params.actor.tenantId,
        actorId: params.actor.actorId,
        actorRole: params.actor.role,
        deploymentId: params.actor.deploymentId,
        bootGeneration: params.actor.bootGeneration,
        policyEpoch: params.actor.policyEpoch,
        controlEpoch: params.actor.controlEpoch,
        operationId: params.operationId,
        action: params.actionName,
        space: params.space,
        resourceId: params.botId,
        revision: params.bot?.permissionRevision ?? null,
        outcome: 'denied',
        errorCode: params.errorCode,
        metadata,
        createdAt: now,
      });
    } catch {
      // Never mask a security denial behind an auxiliary audit failure.
    }

    if (params.bot !== null) {
      try {
        await store.appendAudit({
          auditId,
          tenantId: params.actor.tenantId,
          botId: params.botId,
          actorId: params.actor.actorId,
          actorRole: params.actor.role,
          operationId: params.operationId,
          eventKind: 'tool_access_denied',
          space: params.space,
          toolId: params.toolId,
          actionName: params.actionName,
          outcome: 'denied',
          httpStatus: params.httpStatus,
          errorCode: params.errorCode,
          permissionRevision,
          summary: params.summary,
          before: sanitizeWb30AuditMetadata({
            botId: params.botId,
            toolId: params.toolId,
            actionName: params.actionName,
            space: wb30SpaceKey(params.space),
            permissionRevision,
            ...(params.targetResourceId !== undefined
              ? { targetResourceId: params.targetResourceId }
              : {}),
          }),
          after: sanitizeWb30AuditMetadata({
            outcome: 'denied',
            httpStatus: params.httpStatus,
            errorCode: params.errorCode,
            effectiveMode: params.effectiveMode,
            deniedByLayers: [...params.deniedByLayers],
            reason: params.reason,
            sideEffects: 0,
          }),
          at: now,
        });
      } catch {
        // Never mask a security denial behind an auxiliary audit failure.
      }
    }

    return auditId;
  }

  // -------------------------------------------------------------------------
  // GET /bots/:id/access
  // -------------------------------------------------------------------------

  async function getBotAccess(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<AccessViewResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    if (!isValidWb30Identifier(input.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }

    let requestedSpace: Wb30Space | null = null;
    if (input.space !== undefined && input.space !== null) {
      const spaceRes = parseSpace(input.space);
      if (!spaceRes.ok) return spaceRes;
      requestedSpace = spaceRes.data;
      const spaceAuth = await authorize(actor, requestedSpace);
      if (!spaceAuth.ok) return spaceAuth;
    }

    const bot = await store.getBotAccess(actor.tenantId, input.botId);
    if (!bot) {
      return wb30Err('NOT_FOUND', `Bot "${input.botId}" was not found.`);
    }

    const authorizedLocations = await resolveAuthorizedLocations(actor, bot);
    const isOwner = bot.ownerActorId === actor.actorId;

    if (requestedSpace !== null) {
      if (requestedSpace.kind === 'personal' && !isOwner) {
        return wb30Err('NOT_FOUND', `Bot "${input.botId}" was not found.`);
      }
      const inBotLocations = bot.locations.some((loc) =>
        sameWb30Space(loc, requestedSpace!),
      );
      if (!inBotLocations && !(isOwner && bot.locations.length === 0)) {
        return wb30Err(
          'FORBIDDEN',
          `Bot "${input.botId}" is not authorized in the requested space.`,
        );
      }
    } else if (authorizedLocations.length === 0 && !isOwner) {
      return wb30Err('NOT_FOUND', `Bot "${input.botId}" was not found.`);
    }

    const evaluationSpaces: readonly Wb30Space[] =
      requestedSpace !== null
        ? bot.locations.some((loc) => sameWb30Space(loc, requestedSpace!))
          ? [requestedSpace]
          : []
        : authorizedLocations;

    const projection = await evaluateBotProjectionInSpaces(
      actor,
      bot,
      evaluationSpaces,
      authorizedLocations,
    );

    const skills: readonly AccessSkillView[] = Object.freeze(
      bot.skills.map((s) =>
        Object.freeze({
          skillId: s.skillId,
          id: s.skillId,
          label: s.label,
          description: s.description,
          enabled: s.enabled,
          editable: s.editable && isWriterRole(actor.role),
        }),
      ),
    );

    return wb30Ok(
      Object.freeze({
        botId: bot.botId,
        permissionRevision: bot.permissionRevision,
        skills,
        tools: projection.tools,
        locations: authorizedLocations,
        effectiveGrantIds: projection.effectiveGrantIds,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // PATCH /bots/:id/access
  // -------------------------------------------------------------------------

  async function patchBotAccess(
    actor: Wb30ActorContext,
    rawCmd: PatchBotAccessCmd | Readonly<Record<string, unknown>>,
    routeBotId?: string,
  ): Promise<Wb30Result<AccessPatchResult>> {
    // Re-verify base authentication/revocation before returning any validation error.
    const preAuth = await authorize(actor, null);
    if (!preAuth.ok) return preAuth;

    const parsedRes = parsePatchBotAccessInput(rawCmd, routeBotId);
    if (!parsedRes.ok) return parsedRes;
    const parsed = parsedRes.data;

    const canonicalPayload = Object.freeze({
      botId: parsed.botId,
      expectedPermissionRevision: parsed.expectedPermissionRevision,
      skillChanges: parsed.skillChanges,
      toolChanges: parsed.toolChanges,
      locationSpaces: parsed.locationSpaces,
    });

    return executeIdempotentCommand({
      actor,
      action: 'wb30.access.bot.patch',
      cmd: parsed.cmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        botId: parsed.botId,
        expectedPermissionRevision: parsed.expectedPermissionRevision,
      },
      execute: async (tx, parsedCmd) => {
        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message:
                'Policy epoch is stale; refresh permissions before saving.',
              retryable: false,
            },
            resourceId: parsed.botId,
          };
        }

        const bot = await store.getBotAccess(actor.tenantId, parsed.botId, tx);
        if (!bot) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Bot "${parsed.botId}" was not found.`,
              retryable: false,
            },
          };
        }

        if (bot.policyEpoch > parsedCmd.expectedPolicyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message:
                'Bot policyEpoch has advanced; refresh before updating permissions.',
              retryable: false,
              currentRevision: bot.permissionRevision,
            },
            resourceId: bot.botId,
            revision: bot.permissionRevision,
          };
        }

        // Strict space visibility / ownership check.
        const isOwner = bot.ownerActorId === actor.actorId;
        if (parsedCmd.space.kind === 'personal' && !isOwner) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Bot "${parsed.botId}" was not found in personal space.`,
              retryable: false,
            },
          };
        }

        const botHasCmdSpace = bot.locations.some((loc) =>
          sameWb30Space(loc, parsedCmd.space),
        );
        if (!botHasCmdSpace && !(isOwner && bot.locations.length === 0)) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: `Bot "${parsed.botId}" is not authorized in space "${wb30SpaceKey(parsedCmd.space)}".`,
              retryable: false,
            },
            resourceId: bot.botId,
            revision: bot.permissionRevision,
          };
        }

        // Partitioned permissionRevision optimistic lock check.
        if (bot.permissionRevision !== parsed.expectedPermissionRevision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected permissionRevision "${parsed.expectedPermissionRevision}" does not match current "${bot.permissionRevision}".`,
              retryable: false,
              currentRevision: bot.permissionRevision,
            },
            resourceId: bot.botId,
            revision: bot.permissionRevision,
          };
        }

        // Optional cross-check with A4 BotPolicyPort if wired.
        if (botPolicyPort) {
          const policyRes = await botPolicyPort.getBotPolicy(actor, {
            botId: bot.botId,
            space: parsedCmd.space,
          });
          if (!policyRes.ok) {
            return {
              ok: false,
              error: policyRes.error,
              resourceId: bot.botId,
              revision: bot.permissionRevision,
            };
          }
          if (policyRes.data.lifecycle === 'deactivated') {
            return {
              ok: false,
              error: {
                code: 'CAPABILITY_UNSUPPORTED',
                httpStatus: 422,
                message: `Deactivated bot "${bot.botId}" permissions cannot be edited.`,
                retryable: false,
              },
              resourceId: bot.botId,
              revision: bot.permissionRevision,
            };
          }
        }

        // Validate skillChanges (skills NEVER expand grants).
        const skillMap = new Map<string, AccessSkillRecord>();
        for (const skill of bot.skills) {
          skillMap.set(skill.skillId, skill);
        }
        const skillChangeMap = new Map<string, boolean>();
        for (const change of parsed.skillChanges) {
          const existing = skillMap.get(change.skillId);
          if (!existing) {
            return {
              ok: false,
              error: {
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: `Unknown skillId "${change.skillId}" on bot "${bot.botId}".`,
                retryable: false,
              },
              resourceId: bot.botId,
              revision: bot.permissionRevision,
            };
          }
          if (!existing.editable) {
            return {
              ok: false,
              error: {
                code: 'FORBIDDEN',
                httpStatus: 403,
                message: `Skill "${change.skillId}" is locked and cannot be modified.`,
                retryable: false,
              },
              resourceId: bot.botId,
              revision: bot.permissionRevision,
            };
          }
          skillChangeMap.set(change.skillId, change.enabled);
        }

        // Validate locationSpaces (cannot add unauthorized space or exceed bot baseGrantIds ceiling).
        const baseGrantSet = new Set(bot.baseGrantIds);
        let nextLocations = bot.locations;
        let locationsChanged = false;
        if (parsed.locationSpaces !== null) {
          for (const targetSpace of parsed.locationSpaces) {
            if (targetSpace.kind === 'personal' && !isOwner) {
              return {
                ok: false,
                error: {
                  code: 'FORBIDDEN',
                  httpStatus: 403,
                  message:
                    'Only the bot owner may attach a bot to personal space.',
                  retryable: false,
                },
                resourceId: bot.botId,
                revision: bot.permissionRevision,
              };
            }
            const locAuth = await authorize(actor, targetSpace);
            if (!locAuth.ok) {
              return {
                ok: false,
                error: locAuth.error,
                resourceId: bot.botId,
                revision: bot.permissionRevision,
              };
            }
            const spaceGrantId = defaultSpaceGrantId(targetSpace);
            if (!baseGrantSet.has(spaceGrantId)) {
              return {
                ok: false,
                error: {
                  code: 'FORBIDDEN',
                  httpStatus: 403,
                  message: `Location "${wb30SpaceKey(targetSpace)}" exceeds authorized grant boundary for bot "${bot.botId}".`,
                  retryable: false,
                },
                resourceId: bot.botId,
                revision: bot.permissionRevision,
              };
            }
            const projPolicy = await store.getProjectPolicy(
              actor.tenantId,
              targetSpace,
              tx,
            );
            if (
              !projPolicy ||
              (projPolicy.allowedBotIds !== null &&
                !projPolicy.allowedBotIds.includes(bot.botId))
            ) {
              return {
                ok: false,
                error: {
                  code: 'FORBIDDEN',
                  httpStatus: 403,
                  message: `Project policy for "${wb30SpaceKey(targetSpace)}" does not permit bot "${bot.botId}".`,
                  retryable: false,
                },
                resourceId: bot.botId,
                revision: bot.permissionRevision,
              };
            }
          }

          const beforeLocKeys = bot.locations.map(wb30SpaceKey).sort();
          const afterLocKeys = parsed.locationSpaces.map(wb30SpaceKey).sort();
          locationsChanged =
            beforeLocKeys.length !== afterLocKeys.length ||
            beforeLocKeys.some((k, idx) => k !== afterLocKeys[idx]);
          nextLocations = parsed.locationSpaces;
        }

        // Compute before projection & validate toolChanges against live intersection ceiling.
        const beforeAuthLocations = await resolveAuthorizedLocations(actor, bot);
        const beforeEvalSpaces = botHasCmdSpace
          ? [parsedCmd.space]
          : beforeAuthLocations;
        const beforeProjection = await evaluateBotProjectionInSpaces(
          actor,
          bot,
          beforeEvalSpaces,
          beforeAuthLocations,
          tx,
        );

        const subjectPolicyInSpace = await store.getSubjectPolicy(
          actor.tenantId,
          actor.actorId,
          parsedCmd.space,
          tx,
        );
        const projectPolicyInSpace = await store.getProjectPolicy(
          actor.tenantId,
          parsedCmd.space,
          tx,
        );

        const toolMap = new Map<string, AccessToolRecord>();
        for (const tool of bot.tools) {
          toolMap.set(tool.toolId, tool);
        }
        const toolChangeMap = new Map<string, Wb30ToolAccessMode>();

        for (const change of parsed.toolChanges) {
          const existing = toolMap.get(change.toolId);
          if (!existing) {
            return {
              ok: false,
              error: {
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: `Unknown toolId "${change.toolId}" on bot "${bot.botId}".`,
                retryable: false,
              },
              resourceId: bot.botId,
              revision: bot.permissionRevision,
            };
          }

          const intersection = computeEffectiveIntersection({
            actorRole: actor.role,
            requiresWriteRole: existing.requiresWriteRole,
            subjectToolMode: subjectPolicyModeForTool(
              subjectPolicyInSpace,
              existing.toolId,
            ),
            projectPolicyMode: projectPolicyModeForBot(
              projectPolicyInSpace,
              bot.botId,
              existing.toolId,
            ),
            botToolMode: existing.mode,
            botCeilingMode: existing.ceilingMode,
          });

          // Grant ceiling check: cannot set a tool above allowedModes or activate an ungranted tool.
          if (
            !intersection.allowedModes.includes(change.mode) ||
            (change.mode !== 'deny' && !baseGrantSet.has(existing.grantId))
          ) {
            return {
              ok: false,
              error: {
                code: 'FORBIDDEN',
                httpStatus: 403,
                message: `Requested mode "${change.mode}" for tool "${existing.toolId}" exceeds authorized policy ceiling (${intersection.allowedModes.join('/')}).`,
                retryable: false,
                details: {
                  botId: bot.botId,
                  toolId: existing.toolId,
                  requestedMode: change.mode,
                  allowedModes: intersection.allowedModes,
                },
              },
              resourceId: bot.botId,
              revision: bot.permissionRevision,
              auditMetadata: {
                toolId: existing.toolId,
                requestedMode: change.mode,
                allowedModes: intersection.allowedModes,
              },
            };
          }

          toolChangeMap.set(change.toolId, change.mode);
        }

        // Apply changes atomically, keeping baseGrantIds strictly immutable.
        const toolDiffs: {
          toolId: string;
          label: string;
          before: Wb30ToolAccessMode;
          after: Wb30ToolAccessMode;
        }[] = [];
        const skillDiffs: {
          skillId: string;
          label: string;
          before: boolean;
          after: boolean;
        }[] = [];

        const nextSkills: readonly AccessSkillRecord[] = Object.freeze(
          bot.skills.map((skill) => {
            const targetEnabled = skillChangeMap.get(skill.skillId);
            if (targetEnabled === undefined || targetEnabled === skill.enabled) {
              return skill;
            }
            skillDiffs.push({
              skillId: skill.skillId,
              label: skill.label,
              before: skill.enabled,
              after: targetEnabled,
            });
            return Object.freeze({ ...skill, enabled: targetEnabled });
          }),
        );

        const nextTools: readonly AccessToolRecord[] = Object.freeze(
          bot.tools.map((tool) => {
            const targetMode = toolChangeMap.get(tool.toolId);
            if (targetMode === undefined || targetMode === tool.mode) {
              return tool;
            }
            toolDiffs.push({
              toolId: tool.toolId,
              label: tool.label,
              before: tool.mode,
              after: targetMode,
            });
            return Object.freeze({ ...tool, mode: targetMode });
          }),
        );

        const nextVersion = bot.permissionVersion + 1;
        const nextRev = nextPermissionRevision(
          bot.permissionRevision,
          nextVersion,
        );
        const now = clock.nowIso();

        const updatedBot: BotAccessRecord = Object.freeze({
          ...bot,
          permissionVersion: nextVersion,
          permissionRevision: nextRev,
          skills: nextSkills,
          tools: nextTools,
          locations: nextLocations,
          baseGrantIds: bot.baseGrantIds,
          updatedByActorId: actor.actorId,
          updatedAt: now,
        });

        await store.saveBotAccess(updatedBot, tx);

        // Authoritative readback inside the same transaction.
        const readback = await store.getBotAccess(actor.tenantId, bot.botId, tx);
        if (!readback || readback.permissionRevision !== nextRev) {
          throw new Error(
            `Access readback verification failed for bot "${bot.botId}".`,
          );
        }

        const afterAuthLocations = await resolveAuthorizedLocations(
          actor,
          readback,
        );
        const afterEvalSpaces = readback.locations.some((loc) =>
          sameWb30Space(loc, parsedCmd.space),
        )
          ? [parsedCmd.space]
          : afterAuthLocations;
        const afterProjection = await evaluateBotProjectionInSpaces(
          actor,
          readback,
          afterEvalSpaces,
          afterAuthLocations,
          tx,
        );

        // Hard invariant check: zero unauthorized grants beyond baseGrantIds.
        for (const grantId of afterProjection.effectiveGrantIds) {
          if (!baseGrantSet.has(grantId)) {
            throw new Error(
              `Invariant violation: unauthorized grant "${grantId}" detected on bot "${bot.botId}".`,
            );
          }
        }

        const addedGrantIds = computeAddedGrantIds(
          beforeProjection.effectiveGrantIds,
          afterProjection.effectiveGrantIds,
        );

        // Hard invariant check: toggling skills alone NEVER adds any grant.
        if (parsed.toolChanges.length === 0 && !locationsChanged && addedGrantIds.length > 0) {
          throw new Error(
            `Invariant violation: skill-only toggle attempted to add grants [${addedGrantIds.join(', ')}].`,
          );
        }

        const summary = formatAccessAuditSummary({
          toolDiffs,
          skillDiffs,
          locationsChanged,
        });

        const auditId = nextAuditId(
          'aud_acc',
          `${actor.tenantId}:${actor.actorId}:${bot.botId}:${parsedCmd.operationId}:${nextRev}`,
        );

        const beforeSnapshot = snapshotAccessStateForAudit(
          bot,
          beforeProjection.tools,
          beforeProjection.effectiveGrantIds,
        );
        const afterSnapshot = snapshotAccessStateForAudit(
          readback,
          afterProjection.tools,
          afterProjection.effectiveGrantIds,
          { addedGrantIds: [...addedGrantIds] },
        );

        await store.appendAudit(
          {
            auditId,
            tenantId: actor.tenantId,
            botId: readback.botId,
            actorId: actor.actorId,
            actorRole: actor.role,
            operationId: parsedCmd.operationId,
            eventKind: 'access_patch',
            space: parsedCmd.space,
            toolId: toolDiffs.length === 1 ? (toolDiffs[0]?.toolId ?? null) : null,
            actionName: 'wb30.access.bot.patch',
            outcome: 'committed',
            httpStatus: 200,
            errorCode: null,
            permissionRevision: readback.permissionRevision,
            summary,
            before: beforeSnapshot,
            after: afterSnapshot,
            at: now,
          },
          tx,
        );

        return {
          ok: true,
          resourceId: readback.botId,
          revision: readback.permissionRevision,
          httpStatus: 200,
          auditMetadata: {
            botId: readback.botId,
            permissionAuditId: auditId,
            previousPermissionRevision: bot.permissionRevision,
            permissionRevision: readback.permissionRevision,
            addedGrantIds: [...addedGrantIds],
            toolDiffCount: toolDiffs.length,
            skillDiffCount: skillDiffs.length,
            locationsChanged,
            summary,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              botId: readback.botId,
              permissionRevision: readback.permissionRevision,
              auditId,
              effectiveGrantIds: afterProjection.effectiveGrantIds,
              addedGrantIds,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.access.updated',
              payload: {
                botId: readback.botId,
                permissionRevision: readback.permissionRevision,
                auditId,
                addedGrantIds: [...addedGrantIds],
              },
            },
          ],
        };
      },
    });
  }

  // -------------------------------------------------------------------------
  // GET /bots/:id/access/audit
  // -------------------------------------------------------------------------

  async function getBotAccessAudit(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<AccessAuditResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    if (!isValidWb30Identifier(input.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }

    let requestedSpace: Wb30Space | null = null;
    if (input.space !== undefined && input.space !== null) {
      const spaceRes = parseSpace(input.space);
      if (!spaceRes.ok) return spaceRes;
      requestedSpace = spaceRes.data;
      const spaceAuth = await authorize(actor, requestedSpace);
      if (!spaceAuth.ok) return spaceAuth;
    }

    const bot = await store.getBotAccess(actor.tenantId, input.botId);
    if (!bot) {
      return wb30Err('NOT_FOUND', `Bot "${input.botId}" was not found.`);
    }

    const authorizedLocations = await resolveAuthorizedLocations(actor, bot);
    const isOwner = bot.ownerActorId === actor.actorId;

    if (requestedSpace !== null) {
      if (requestedSpace.kind === 'personal' && !isOwner) {
        return wb30Err('NOT_FOUND', `Bot "${input.botId}" was not found.`);
      }
      const inBotLocations = bot.locations.some((loc) =>
        sameWb30Space(loc, requestedSpace!),
      );
      if (!inBotLocations && !(isOwner && bot.locations.length === 0)) {
        return wb30Err(
          'FORBIDDEN',
          `Bot "${input.botId}" audit is not accessible in the requested space.`,
        );
      }
    } else if (authorizedLocations.length === 0 && !isOwner) {
      return wb30Err('NOT_FOUND', `Bot "${input.botId}" was not found.`);
    }

    const rawEntries = await store.listAudits(actor.tenantId, {
      botId: bot.botId,
      ...(requestedSpace !== null ? { space: requestedSpace } : {}),
    });

    // Defense-in-depth: never leak audit entries from a space the caller cannot access.
    const visibleEntries: AccessAuditEntryView[] = [];
    for (const entry of rawEntries) {
      if (entry.space.kind === 'personal') {
        if (!isOwner) continue;
      } else {
        const entrySpaceAuth = await authorize(actor, entry.space);
        if (!entrySpaceAuth.ok) continue;
      }
      visibleEntries.push(toAuditEntryView(entry));
    }

    return wb30Ok(
      Object.freeze({
        botId: bot.botId,
        permissionRevision: bot.permissionRevision,
        entries: Object.freeze(visibleEntries),
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // Real-Time Tool Access Intersection Evaluator (for A1 / A3 / B10-denied)
  // -------------------------------------------------------------------------

  async function evaluateEffectiveToolAccess(
    ctx: AccessEvaluationCallContext,
    botId: string,
    toolId: string,
    actionConfirmation?: Wb30ActionConfirmation | null,
  ): Promise<Wb30Result<EffectiveToolAccessDecision>> {
    const actionName = ctx.actionName ?? `wb30.access.tool.${toolId}`;
    const operationId =
      ctx.operationId && isValidWb30Identifier(ctx.operationId)
        ? ctx.operationId
        : `eval_${sha256Hex(`${ctx.actor.tenantId}:${ctx.actor.actorId}:${botId}:${toolId}:${clock.nowIso()}`).slice(0, 20)}`;

    const spaceRes = parseSpace(ctx.space);
    if (!spaceRes.ok) return spaceRes;
    const space = spaceRes.data;

    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }
    if (!isValidWb30Identifier(toolId)) {
      return wb30Err('VALIDATION_ERROR', 'toolId must be a valid identifier.');
    }

    // Layer 0: Re-verify actor authentication, revocation, and space membership FIRST.
    const baseAuth = await authorize(ctx.actor, null);
    if (!baseAuth.ok) {
      const botForAudit =
        ctx.actor.tenantId
          ? await store.getBotAccess(ctx.actor.tenantId, botId)
          : null;
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot: botForAudit,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: baseAuth.httpStatus,
        errorCode: baseAuth.error.code,
        effectiveMode: 'deny',
        deniedByLayers: ['subject'],
        reason: baseAuth.error.message,
        summary: `权限拒绝：${toolId}（主体授权失效 · ${baseAuth.error.code}）`,
      });
      return wb30Err(baseAuth.error.code, baseAuth.error.message, {
        httpStatus: baseAuth.httpStatus,
        retryable: false,
        details: {
          botId,
          toolId,
          space,
          actionName,
          effectiveMode: 'deny',
          deniedByLayers: ['subject'],
          denialAuditId,
          deniedHttpStatus: baseAuth.httpStatus,
          ...(space.kind === 'project' ? { deniedProjectId: space.projectId } : {}),
        },
      });
    }

    const spaceAuth = await authorize(ctx.actor, space);
    if (!spaceAuth.ok) {
      const botForAudit = await store.getBotAccess(ctx.actor.tenantId, botId);
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot: botForAudit,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: spaceAuth.httpStatus,
        errorCode: spaceAuth.error.code,
        effectiveMode: 'deny',
        deniedByLayers: ['subject'],
        reason: spaceAuth.error.message,
        summary: `权限拒绝：${toolId}（无目标空间访问权 · ${wb30SpaceKey(space)}）`,
      });
      return wb30Err(spaceAuth.error.code, spaceAuth.error.message, {
        httpStatus: spaceAuth.httpStatus,
        retryable: false,
        details: {
          botId,
          toolId,
          space,
          actionName,
          effectiveMode: 'deny',
          deniedByLayers: ['subject'],
          denialAuditId,
          deniedHttpStatus: spaceAuth.httpStatus,
          ...(space.kind === 'project' ? { deniedProjectId: space.projectId } : {}),
        },
      });
    }

    // Load bot record in actor's tenant (cross-tenant -> 404 NOT_FOUND + denial audit).
    const bot = await store.getBotAccess(ctx.actor.tenantId, botId);
    if (
      !bot ||
      (space.kind === 'personal' && bot.ownerActorId !== ctx.actor.actorId)
    ) {
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot: null,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: 404,
        errorCode: 'NOT_FOUND',
        effectiveMode: 'deny',
        deniedByLayers: ['bot_scope'],
        reason: `Bot "${botId}" was not found or is not visible in space "${wb30SpaceKey(space)}".`,
        summary: `权限拒绝：${toolId}（Bot 不存在或跨空间不可见）`,
      });
      return wb30Err('NOT_FOUND', `Bot "${botId}" was not found.`, {
        httpStatus: 404,
        retryable: false,
        details: {
          botId,
          toolId,
          space,
          actionName,
          effectiveMode: 'deny',
          deniedByLayers: ['bot_scope'],
          denialAuditId,
          deniedHttpStatus: 404,
          ...(space.kind === 'project' ? { deniedProjectId: space.projectId } : {}),
        },
      });
    }

    // Verify bot is attached to target space.
    if (!bot.locations.some((loc) => sameWb30Space(loc, space))) {
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: 403,
        errorCode: 'FORBIDDEN',
        effectiveMode: 'deny',
        deniedByLayers: ['bot_scope'],
        reason: `Bot "${botId}" is not authorized to operate in space "${wb30SpaceKey(space)}".`,
        summary: `权限拒绝：${toolId}（Bot 未获授权在 ${wb30SpaceKey(space)} 运行）`,
      });
      return wb30Err(
        'FORBIDDEN',
        `Bot "${botId}" is not authorized in space "${wb30SpaceKey(space)}".`,
        {
          httpStatus: 403,
          retryable: false,
          details: {
            botId,
            toolId,
            space,
            actionName,
            effectiveMode: 'deny',
            deniedByLayers: ['bot_scope'],
            denialAuditId,
            permissionRevision: bot.permissionRevision,
            deniedHttpStatus: 403,
            ...(space.kind === 'project'
              ? { deniedProjectId: space.projectId }
              : {}),
          },
        },
      );
    }

    // Optional A4 BotPolicyPort lifecycle check.
    if (botPolicyPort) {
      const policyRes = await botPolicyPort.getBotPolicy(ctx.actor, {
        botId,
        space,
      });
      if (!policyRes.ok) {
        const denialAuditId = await recordToolAccessDenialAudit({
          actor: ctx.actor,
          space,
          bot,
          botId,
          toolId,
          operationId,
          actionName,
          targetResourceId: ctx.targetResourceId,
          httpStatus: policyRes.httpStatus,
          errorCode: policyRes.error.code,
          effectiveMode: 'deny',
          deniedByLayers: ['bot_scope'],
          reason: policyRes.error.message,
          summary: `权限拒绝：${toolId}（Bot 策略校验未通过）`,
        });
        return wb30Err(policyRes.error.code, policyRes.error.message, {
          httpStatus: policyRes.httpStatus,
          retryable: false,
          details: {
            botId,
            toolId,
            space,
            actionName,
            effectiveMode: 'deny',
            deniedByLayers: ['bot_scope'],
            denialAuditId,
            permissionRevision: bot.permissionRevision,
            deniedHttpStatus: policyRes.httpStatus,
            ...(space.kind === 'project'
              ? { deniedProjectId: space.projectId }
              : {}),
          },
        });
      }
      if (
        policyRes.data.lifecycle === 'paused' ||
        policyRes.data.lifecycle === 'deactivated' ||
        policyRes.data.lifecycle === 'unknown'
      ) {
        const denialAuditId = await recordToolAccessDenialAudit({
          actor: ctx.actor,
          space,
          bot,
          botId,
          toolId,
          operationId,
          actionName,
          targetResourceId: ctx.targetResourceId,
          httpStatus: 403,
          errorCode: 'FORBIDDEN',
          effectiveMode: 'deny',
          deniedByLayers: ['bot_scope'],
          reason: `Bot "${botId}" lifecycle "${policyRes.data.lifecycle}" cannot execute tool "${toolId}".`,
          summary: `权限拒绝：${toolId}（Bot 当前生命周期 ${policyRes.data.lifecycle} 不可执行）`,
        });
        return wb30Err(
          'FORBIDDEN',
          `Bot "${botId}" lifecycle "${policyRes.data.lifecycle}" prohibits tool execution.`,
          {
            httpStatus: 403,
            retryable: false,
            details: {
              botId,
              toolId,
              space,
              actionName,
              effectiveMode: 'deny',
              deniedByLayers: ['bot_scope'],
              denialAuditId,
              permissionRevision: bot.permissionRevision,
              deniedHttpStatus: 403,
              ...(space.kind === 'project'
                ? { deniedProjectId: space.projectId }
                : {}),
            },
          },
        );
      }
    }

    // Look up tool on bot (missing tool fails closed to deny).
    const tool = bot.tools.find((t) => t.toolId === toolId);
    if (!tool) {
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: 403,
        errorCode: 'FORBIDDEN',
        effectiveMode: 'deny',
        deniedByLayers: ['bot_scope'],
        reason: `Tool "${toolId}" is not authorized on bot "${botId}".`,
        summary: `权限拒绝：${toolId}（未在 Bot 工具白名单内）`,
      });
      return wb30Err(
        'FORBIDDEN',
        `Tool "${toolId}" is not authorized on bot "${botId}".`,
        {
          httpStatus: 403,
          retryable: false,
          details: {
            botId,
            toolId,
            space,
            actionName,
            effectiveMode: 'deny',
            deniedByLayers: ['bot_scope'],
            denialAuditId,
            permissionRevision: bot.permissionRevision,
            deniedHttpStatus: 403,
            ...(space.kind === 'project'
              ? { deniedProjectId: space.projectId }
              : {}),
          },
        },
      );
    }

    // Intersect 3 server layers: Subject Authorization ∩ Project Policy ∩ Bot Allowed Scope.
    const subjectPolicy = await store.getSubjectPolicy(
      ctx.actor.tenantId,
      ctx.actor.actorId,
      space,
    );
    const projectPolicy = await store.getProjectPolicy(
      ctx.actor.tenantId,
      space,
    );

    const intersection = computeEffectiveIntersection({
      actorRole: ctx.actor.role,
      requiresWriteRole: tool.requiresWriteRole,
      subjectToolMode: subjectPolicyModeForTool(subjectPolicy, tool.toolId),
      projectPolicyMode: projectPolicyModeForBot(
        projectPolicy,
        bot.botId,
        tool.toolId,
      ),
      botToolMode: tool.mode,
      botCeilingMode: tool.ceilingMode,
    });

    const authorizedLocations = await resolveAuthorizedLocations(ctx.actor, bot);
    const projection = await evaluateBotProjectionInSpaces(
      ctx.actor,
      bot,
      [space],
      authorizedLocations,
    );

    // Verify the tool's grant is actually within the bot's effective grant set.
    const hasEffectiveToolGrant = projection.effectiveGrantIds.includes(
      tool.grantId,
    );

    // DENY ALWAYS WINS — even if an actionConfirmation was provided!
    if (intersection.effectiveMode === 'deny' || !hasEffectiveToolGrant) {
      const deniedByLayers: readonly AccessDeniedLayer[] =
        intersection.deniedByLayers.length > 0
          ? intersection.deniedByLayers
          : ['bot_scope'];
      const errorCode: Wb30ErrorCode =
        tool.requiresWriteRole && !isWriterRole(ctx.actor.role)
          ? 'READ_ONLY_ROLE'
          : 'FORBIDDEN';
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: 403,
        errorCode,
        effectiveMode: 'deny',
        deniedByLayers,
        reason: `Tool "${tool.toolId}" denied by intersection (${deniedByLayers.join(', ')}).`,
        summary: `权限拒绝：${tool.label}（${deniedByLayers.join(' / ')} 拒绝）`,
      });
      return wb30Err(
        errorCode,
        `Tool "${tool.toolId}" is denied by effective permission intersection (${deniedByLayers.join(', ')}).`,
        {
          httpStatus: 403,
          retryable: false,
          details: {
            botId,
            toolId,
            space,
            actionName,
            effectiveMode: 'deny',
            deniedByLayers,
            denialAuditId,
            permissionRevision: bot.permissionRevision,
            deniedHttpStatus: 403,
            ...(space.kind === 'project'
              ? { deniedProjectId: space.projectId }
              : {}),
          },
        },
      );
    }

    // ALLOW: all three layers explicitly allowed this tool.
    if (intersection.effectiveMode === 'allow') {
      return wb30Ok(
        Object.freeze({
          allowed: true as const,
          botId,
          toolId,
          space,
          effectiveMode: 'allow' as const,
          permissionRevision: bot.permissionRevision,
          effectiveGrantIds: projection.effectiveGrantIds,
          confirmationConsumed: false,
          confirmationId: null,
          actionId: null,
          layers: Object.freeze({
            subjectMode: intersection.subjectMode,
            projectPolicyMode: intersection.projectPolicyMode,
            botMode: intersection.botMode,
          }),
        }),
        200,
      );
    }

    // CONFIRM: requires valid, matching, unexpired, single-use actionConfirmation.
    if (actionConfirmation === undefined || actionConfirmation === null) {
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: 403,
        errorCode: 'FORBIDDEN',
        effectiveMode: 'confirm',
        deniedByLayers: ['confirmation'],
        reason: `Tool "${tool.toolId}" requires explicit single-action confirmation.`,
        summary: `权限拒绝：${tool.label}（缺少单次动作确认）`,
      });
      return wb30Err(
        'FORBIDDEN',
        `Tool "${tool.toolId}" requires explicit single-action confirmation before execution.`,
        {
          httpStatus: 403,
          retryable: false,
          details: {
            botId,
            toolId,
            space,
            actionName,
            effectiveMode: 'confirm',
            requiresConfirmation: true,
            deniedByLayers: ['confirmation'],
            denialAuditId,
            permissionRevision: bot.permissionRevision,
            deniedHttpStatus: 403,
            ...(space.kind === 'project'
              ? { deniedProjectId: space.projectId }
              : {}),
          },
        },
      );
    }

    const parsedConf = parseActionConfirmation(actionConfirmation);
    if (!parsedConf.ok) {
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: 403,
        errorCode: 'FORBIDDEN',
        effectiveMode: 'confirm',
        deniedByLayers: ['confirmation'],
        reason: parsedConf.error.message,
        summary: `权限拒绝：${tool.label}（单次确认载荷无效）`,
      });
      return wb30Err('FORBIDDEN', parsedConf.error.message, {
        httpStatus: 403,
        retryable: false,
        details: {
          botId,
          toolId,
          space,
          actionName,
          effectiveMode: 'confirm',
          deniedByLayers: ['confirmation'],
          denialAuditId,
          permissionRevision: bot.permissionRevision,
          deniedHttpStatus: 403,
        },
      });
    }

    const conf = parsedConf.data;
    let mismatchReason: string | null = null;
    if (conf.actorId !== ctx.actor.actorId) {
      mismatchReason = 'Confirmation actorId does not match verified actor.';
    } else if (conf.botId !== botId) {
      mismatchReason = 'Confirmation botId does not match target bot.';
    } else if (conf.toolId !== toolId) {
      mismatchReason = 'Confirmation toolId does not match target tool.';
    } else if (!sameWb30Space(conf.space, space)) {
      mismatchReason = 'Confirmation space does not match execution space.';
    } else if (
      conf.permissionRevision !== undefined &&
      conf.permissionRevision !== bot.permissionRevision
    ) {
      mismatchReason = `Confirmation permissionRevision "${conf.permissionRevision}" is stale (current "${bot.permissionRevision}").`;
    } else if (
      conf.expiresAt !== undefined &&
      clock.nowMs() > Date.parse(conf.expiresAt)
    ) {
      mismatchReason = 'Single-action confirmation has expired.';
    } else if (
      ctx.targetResourceId !== undefined &&
      conf.targetFingerprint !== undefined &&
      conf.targetFingerprint !== ctx.targetResourceId
    ) {
      mismatchReason =
        'Confirmation targetFingerprint does not match target resource.';
    }

    if (mismatchReason !== null) {
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: 403,
        errorCode: 'FORBIDDEN',
        effectiveMode: 'confirm',
        deniedByLayers: ['confirmation'],
        reason: mismatchReason,
        summary: `权限拒绝：${tool.label}（单次确认范围不匹配或已过期）`,
      });
      return wb30Err('FORBIDDEN', mismatchReason, {
        httpStatus: 403,
        retryable: false,
        details: {
          botId,
          toolId,
          space,
          actionName,
          effectiveMode: 'confirm',
          deniedByLayers: ['confirmation'],
          denialAuditId,
          permissionRevision: bot.permissionRevision,
          deniedHttpStatus: 403,
        },
      });
    }

    // Atomically consume this confirmationId so `confirm` authorizes strictly ONE action.
    const consumedRes = await transactionRunner.runInTransaction(async (tx) =>
      store.tryConsumeConfirmation(
        {
          tenantId: ctx.actor.tenantId,
          actorId: ctx.actor.actorId,
          confirmationId: conf.confirmationId,
          actionId: conf.actionId,
          botId,
          toolId,
          space,
          permissionRevision: bot.permissionRevision,
          consumedAt: clock.nowIso(),
        },
        tx,
      ),
    );

    if (!consumedRes.consumed) {
      const reason = `Single-action confirmation "${conf.confirmationId}" was already consumed by action "${consumedRes.existing.actionId}".`;
      const denialAuditId = await recordToolAccessDenialAudit({
        actor: ctx.actor,
        space,
        bot,
        botId,
        toolId,
        operationId,
        actionName,
        targetResourceId: ctx.targetResourceId,
        httpStatus: 403,
        errorCode: 'FORBIDDEN',
        effectiveMode: 'confirm',
        deniedByLayers: ['confirmation'],
        reason,
        summary: `权限拒绝：${tool.label}（单次确认不可重复使用）`,
      });
      return wb30Err('FORBIDDEN', reason, {
        httpStatus: 403,
        retryable: false,
        details: {
          botId,
          toolId,
          space,
          actionName,
          effectiveMode: 'confirm',
          deniedByLayers: ['confirmation'],
          confirmationAlreadyConsumed: true,
          denialAuditId,
          permissionRevision: bot.permissionRevision,
          deniedHttpStatus: 403,
        },
      });
    }

    return wb30Ok(
      Object.freeze({
        allowed: true as const,
        botId,
        toolId,
        space,
        effectiveMode: 'confirm' as const,
        permissionRevision: bot.permissionRevision,
        effectiveGrantIds: projection.effectiveGrantIds,
        confirmationConsumed: true,
        confirmationId: conf.confirmationId,
        actionId: conf.actionId,
        layers: Object.freeze({
          subjectMode: intersection.subjectMode,
          projectPolicyMode: intersection.projectPolicyMode,
          botMode: intersection.botMode,
        }),
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // Structure-Only Bot Access Copy (Zero Copied Grants Invariant)
  // -------------------------------------------------------------------------

  async function copyBotAccessStructureOnly(
    actor: Wb30ActorContext,
    input: Readonly<{
      sourceBotId: string;
      targetBotId: string;
      targetOwnerActorId?: string;
    }>,
  ): Promise<Wb30Result<CopyBotAccessResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    if (!isWriterRole(actor.role)) {
      return wb30Err(
        'READ_ONLY_ROLE',
        `Role "${actor.role}" cannot copy bot access structure.`,
      );
    }

    if (
      !isValidWb30Identifier(input.sourceBotId) ||
      !isValidWb30Identifier(input.targetBotId)
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        'sourceBotId and targetBotId must be valid identifiers.',
      );
    }
    if (input.sourceBotId === input.targetBotId) {
      return wb30Err(
        'VALIDATION_ERROR',
        'targetBotId must differ from sourceBotId.',
      );
    }

    const source = await store.getBotAccess(actor.tenantId, input.sourceBotId);
    if (!source) {
      return wb30Err(
        'NOT_FOUND',
        `Source bot "${input.sourceBotId}" was not found.`,
      );
    }

    const authorizedLocations = await resolveAuthorizedLocations(actor, source);
    if (authorizedLocations.length === 0 && source.ownerActorId !== actor.actorId) {
      return wb30Err(
        'NOT_FOUND',
        `Source bot "${input.sourceBotId}" was not found.`,
      );
    }

    const now = clock.nowIso();
    const copiedRecord: BotAccessRecord = Object.freeze({
      botId: input.targetBotId,
      tenantId: actor.tenantId,
      ownerActorId: input.targetOwnerActorId ?? actor.actorId,
      permissionVersion: 1,
      permissionRevision: 'perm-v1',
      policyEpoch: actor.policyEpoch,
      // Structure only: every skill starts disabled, every tool starts denied, 0 locations, 0 grants.
      skills: Object.freeze(
        source.skills.map((s) => Object.freeze({ ...s, enabled: false })),
      ),
      tools: Object.freeze(
        source.tools.map((t) =>
          Object.freeze({
            ...t,
            mode: 'deny' as const,
            ceilingMode: 'deny' as const,
          }),
        ),
      ),
      locations: Object.freeze([]),
      baseGrantIds: Object.freeze([]),
      copiedFromBotId: source.botId,
      updatedByActorId: actor.actorId,
      createdAt: now,
      updatedAt: now,
    });

    await transactionRunner.runInTransaction(async (tx) => {
      await store.saveBotAccess(copiedRecord, tx);
    });

    return wb30Ok(
      Object.freeze({
        botId: copiedRecord.botId,
        sourceBotId: source.botId,
        permissionRevision: copiedRecord.permissionRevision,
        effectiveGrantIds: Object.freeze([]),
        addedGrantIds: Object.freeze([]),
        copiedGrantsCount: 0 as const,
      }),
      201,
    );
  }

  return Object.freeze({
    store,
    getBotAccess,
    patchBotAccess,
    getBotAccessAudit,
    evaluateEffectiveToolAccess,
    copyBotAccessStructureOnly,
  });
}

// ---------------------------------------------------------------------------
// Top-Level Exported `evaluateEffectiveToolAccess`
// ---------------------------------------------------------------------------

/**
 * Real-time 4-layer permission intersection check for A1/A3 pre-execution verification.
 *
 * Usage modes:
 * 1. Pass `{ service, actor, space, ... }` to run full live store lookup, single-action
 *    confirmation consumption, and immutable denial auditing (preferred for A1/A3 runtime).
 * 2. Pass `{ store, authorize, auditStore, clock, transactionRunner, actor, space, ... }`
 *    to evaluate directly against explicit ports.
 * 3. Pass inline `{ actor, space, subjectToolModes, projectToolModes, botToolModes }`
 *    for stateless/unit intersection evaluation (still fail-closed & records denial audit if `auditStore` given).
 */
export async function evaluateEffectiveToolAccess(
  ctx: StandaloneToolAccessEvaluationContext,
  botId: string,
  toolId: string,
  actionConfirmation?: Wb30ActionConfirmation | null,
): Promise<Wb30Result<EffectiveToolAccessDecision>> {
  if (ctx === null || typeof ctx !== 'object') {
    return wb30Err('VALIDATION_ERROR', 'ctx must be an object.');
  }
  for (const forbidden of WB30_FORBIDDEN_KEYS) {
    if (Object.hasOwn(ctx, forbidden)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `Rejected forbidden object key "${forbidden}" on ctx.`,
      );
    }
  }
  const dataGuard = assertAccessPayloadSafe(
    {
      actor: ctx.actor,
      space: ctx.space,
      operationId: ctx.operationId,
      actionName: ctx.actionName,
      targetResourceId: ctx.targetResourceId,
      subjectToolModes: ctx.subjectToolModes,
      projectToolModes: ctx.projectToolModes,
      botToolModes: ctx.botToolModes,
      botToolCeilingModes: ctx.botToolCeilingModes,
      effectiveGrantIds: ctx.effectiveGrantIds,
    },
    'ctx',
  );
  if (!dataGuard.ok) return dataGuard;

  if (ctx.service) {
    return ctx.service.evaluateEffectiveToolAccess(
      ctx,
      botId,
      toolId,
      actionConfirmation,
    );
  }

  if (
    ctx.store &&
    ctx.authorize &&
    ctx.auditStore &&
    ctx.clock &&
    ctx.transactionRunner
  ) {
    const ephemeralService = createAccessService({
      store: ctx.store,
      authorize: ctx.authorize,
      auditStore: ctx.auditStore,
      clock: ctx.clock,
      transactionRunner: ctx.transactionRunner,
      botPolicyPort: ctx.botPolicyPort,
      // Unused for evaluateEffectiveToolAccess; provide inert fail-closed stubs.
      operationStore: {
        get: async () => null,
        tryBegin: async () => {
          throw new Error('operationStore is not configured for standalone evaluation.');
        },
        markCommitted: async () => {
          throw new Error('operationStore is not configured for standalone evaluation.');
        },
        markRejected: async () => {
          throw new Error('operationStore is not configured for standalone evaluation.');
        },
      },
      outboxStore: {
        append: async () => ({ inserted: false }),
        listByOperation: async () => [],
      },
    });
    return ephemeralService.evaluateEffectiveToolAccess(
      ctx,
      botId,
      toolId,
      actionConfirmation,
    );
  }

  // Inline stateless intersection path (strictly fail-closed).
  const spaceRes = parseSpace(ctx.space);
  if (!spaceRes.ok) return spaceRes;
  const space = spaceRes.data;

  if (!isValidWb30Identifier(botId)) {
    return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
  }
  if (!isValidWb30Identifier(toolId)) {
    return wb30Err('VALIDATION_ERROR', 'toolId must be a valid identifier.');
  }

  if (ctx.authorize) {
    const baseAuth = await ctx.authorize(ctx.actor, null);
    if (!baseAuth.ok) return baseAuth;
    const spaceAuth = await ctx.authorize(ctx.actor, space);
    if (!spaceAuth.ok) return spaceAuth;
  }

  const intersection = computeEffectiveIntersection({
    actorRole: ctx.actor.role,
    requiresWriteRole:
      ctx.requiresWriteRole ??
      (toolId === 'write' || toolId === 'send' || toolId === 'artifact_save'),
    subjectToolMode: readToolModeFromRecord(ctx.subjectToolModes, toolId),
    projectPolicyMode: readToolModeFromRecord(ctx.projectToolModes, toolId),
    botToolMode: readToolModeFromRecord(ctx.botToolModes, toolId),
    botCeilingMode:
      ctx.botToolCeilingModes !== undefined
        ? readToolModeFromRecord(ctx.botToolCeilingModes, toolId)
        : 'allow',
  });

  const permissionRevision = ctx.permissionRevision ?? 'perm-v1';
  const effectiveGrantIds = Object.freeze([...(ctx.effectiveGrantIds ?? [])]);
  const actionName = ctx.actionName ?? `wb30.access.tool.${toolId}`;

  const appendStandaloneDenial = async (
    errorCode: Wb30ErrorCode,
    deniedByLayers: readonly AccessDeniedLayer[],
    reason: string,
  ): Promise<string | null> => {
    if (!ctx.auditStore) return null;
    const now = ctx.clock?.nowIso() ?? new Date().toISOString();
    const auditId = `aud_deny_${sha256Hex(`${ctx.actor.tenantId}:${ctx.actor.actorId}:${botId}:${toolId}:${now}:${reason}`).slice(0, 24)}`;
    try {
      await ctx.auditStore.append({
        auditId,
        tenantId: ctx.actor.tenantId,
        actorId: ctx.actor.actorId,
        actorRole: ctx.actor.role,
        deploymentId: ctx.actor.deploymentId,
        bootGeneration: ctx.actor.bootGeneration,
        policyEpoch: ctx.actor.policyEpoch,
        controlEpoch: ctx.actor.controlEpoch,
        operationId: ctx.operationId ?? `eval_${auditId.slice(-12)}`,
        action: actionName,
        space,
        resourceId: botId,
        revision: permissionRevision,
        outcome: 'denied',
        errorCode,
        metadata: sanitizeWb30AuditMetadata({
          botId,
          toolId,
          actionName,
          effectiveMode: intersection.effectiveMode,
          deniedByLayers: [...deniedByLayers],
          reason,
          deniedHttpStatus: 403,
        }),
        createdAt: now,
      });
    } catch {
      return null;
    }
    return auditId;
  };

  if (intersection.effectiveMode === 'deny') {
    const errorCode: Wb30ErrorCode =
      (ctx.requiresWriteRole ??
        (toolId === 'write' || toolId === 'send' || toolId === 'artifact_save')) &&
      !isWriterRole(ctx.actor.role)
        ? 'READ_ONLY_ROLE'
        : 'FORBIDDEN';
    const denialAuditId = await appendStandaloneDenial(
      errorCode,
      intersection.deniedByLayers,
      `Tool "${toolId}" denied by intersection.`,
    );
    return wb30Err(
      errorCode,
      `Tool "${toolId}" is denied by effective permission intersection.`,
      {
        httpStatus: 403,
        retryable: false,
        details: {
          botId,
          toolId,
          space,
          actionName,
          effectiveMode: 'deny',
          deniedByLayers: intersection.deniedByLayers,
          ...(denialAuditId ? { denialAuditId } : {}),
          permissionRevision,
          deniedHttpStatus: 403,
        },
      },
    );
  }

  if (intersection.effectiveMode === 'confirm') {
    if (!actionConfirmation) {
      const denialAuditId = await appendStandaloneDenial(
        'FORBIDDEN',
        ['confirmation'],
        `Tool "${toolId}" requires explicit single-action confirmation.`,
      );
      return wb30Err(
        'FORBIDDEN',
        `Tool "${toolId}" requires explicit single-action confirmation.`,
        {
          httpStatus: 403,
          retryable: false,
          details: {
            botId,
            toolId,
            space,
            actionName,
            effectiveMode: 'confirm',
            requiresConfirmation: true,
            deniedByLayers: ['confirmation'],
            ...(denialAuditId ? { denialAuditId } : {}),
            permissionRevision,
            deniedHttpStatus: 403,
          },
        },
      );
    }
    const parsedConf = parseActionConfirmation(actionConfirmation);
    if (
      !parsedConf.ok ||
      parsedConf.data.actorId !== ctx.actor.actorId ||
      parsedConf.data.botId !== botId ||
      parsedConf.data.toolId !== toolId ||
      !sameWb30Space(parsedConf.data.space, space)
    ) {
      const reason = parsedConf.ok
        ? 'Single-action confirmation scope does not match execution context.'
        : parsedConf.error.message;
      const denialAuditId = await appendStandaloneDenial(
        'FORBIDDEN',
        ['confirmation'],
        reason,
      );
      return wb30Err('FORBIDDEN', reason, {
        httpStatus: 403,
        retryable: false,
        details: {
          botId,
          toolId,
          space,
          actionName,
          effectiveMode: 'confirm',
          deniedByLayers: ['confirmation'],
          ...(denialAuditId ? { denialAuditId } : {}),
          permissionRevision,
          deniedHttpStatus: 403,
        },
      });
    }

    return wb30Ok(
      Object.freeze({
        allowed: true as const,
        botId,
        toolId,
        space,
        effectiveMode: 'confirm' as const,
        permissionRevision,
        effectiveGrantIds,
        confirmationConsumed: true,
        confirmationId: parsedConf.data.confirmationId,
        actionId: parsedConf.data.actionId,
        layers: Object.freeze({
          subjectMode: intersection.subjectMode,
          projectPolicyMode: intersection.projectPolicyMode,
          botMode: intersection.botMode,
        }),
      }),
      200,
    );
  }

  return wb30Ok(
    Object.freeze({
      allowed: true as const,
      botId,
      toolId,
      space,
      effectiveMode: 'allow' as const,
      permissionRevision,
      effectiveGrantIds,
      confirmationConsumed: false,
      confirmationId: null,
      actionId: null,
      layers: Object.freeze({
        subjectMode: intersection.subjectMode,
        projectPolicyMode: intersection.projectPolicyMode,
        botMode: intersection.botMode,
      }),
    }),
    200,
  );
}
