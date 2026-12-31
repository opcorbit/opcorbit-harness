/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A4 Directory Domain Service & `BotPolicyPort` Implementation.
 *
 * Guarantees:
 * - Strict tenant, actor, personal-space, and authorized-project isolation (0 leakage).
 * - F4 closure: separates `lifecycle`, `runtime`, `capabilities`, and `unavailableReason`.
 * - Atomic `BotPolicyPort` checks for Wave A1 (`getBotPolicy` & `assertCanStart`).
 * - Idempotent, optimistic-locked lifecycle commands (`preview`, `create`, `pause`, `resume`, `copy`)
 *   with sanitized metadata-only audit and transactional outbox.
 * - Structure-only `copy` guarantees credentials/delegations/history/grants copy counts === 0.
 * - Zero real model calls (offline deterministic preview synthesis only).
 */

import {
  wb30Err,
  wb30Ok,
  type CopyBotCmd,
  type CopyBotResult,
  type CreateBotCmd,
  type CreateBotPreviewCmd,
  type CreateBotPreviewResult,
  type CreateBotResult,
  type GetBotOverviewResult,
  type GetBotsQuery,
  type GetBotsResult,
  type GetBotTemplatesResult,
  type PauseBotCmd,
  type PauseBotResult,
  type ResumeBotCmd,
  type ResumeBotResult,
  type Wb30ActorContext,
  type Wb30BotConfigDraft,
  type Wb30BotOverviewConversation,
  type Wb30BotOverviewWork,
  type Wb30BotPreviewMode,
  type Wb30BotSummary,
  type Wb30Cmd,
  type Wb30Error,
  type Wb30Result,
  type Wb30Space,
} from '../core/contracts.ts';
import {
  executeIdempotentCommand,
  type Wb30AuthorizeFn,
} from '../core/idempotency.ts';
import type {
  AuditPort,
  BotPolicyCheckResult,
  BotPolicyPort,
  ClockPort,
  OperationStorePort,
  OutboxPort,
  TransactionRunnerPort,
  Wb30TransactionContext,
} from '../core/ports.ts';
import {
  assertNoForbiddenKeys,
  isValidWb30Identifier,
  parseCmd,
  parseSpace,
  sha256Hex,
} from '../core/schema.ts';
import {
  canonicalBotName,
  computeBotCounts,
  evaluateBotCapabilities,
  isWriterRole,
  normalizeSearchText,
  sameWb30Space,
  wb30SpaceKey,
} from './policy.ts';
import {
  InMemoryDirectoryStore,
  type DirectoryBotRecord,
  type DirectoryConfigGenerationRequest,
  type DirectoryStorePort,
} from './store.ts';

export interface DirectoryServicePorts {
  readonly authorize: Wb30AuthorizeFn;
  readonly operationStore: OperationStorePort;
  readonly auditStore: AuditPort;
  readonly outboxStore: OutboxPort;
  readonly clock: ClockPort;
  readonly transactionRunner: TransactionRunnerPort;
  readonly store?: DirectoryStorePort;
  /**
   * Optional hook invoked inside the `pause` transaction to revoke active external
   * delegations/runs in addition to stored delegations on the bot record.
   */
  readonly onRevokeBotDelegations?: (
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space: Wb30Space; reason: string }>,
    tx: Wb30TransactionContext,
  ) => Promise<number>;
  /**
   * Optional hook invoked inside `resume` to re-verify actor+bot authorization
   * before re-enabling a paused bot.
   */
  readonly verifyResumeAuthorization?: (
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space: Wb30Space; botRevision: string }>,
  ) => Promise<Wb30Result<void>>;
}

export type UpdateBotDraftConfigCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    config: Partial<Wb30BotConfigDraft>;
  }>;

export type UpdateBotDraftConfigResult = Readonly<{
  receipt: CreateBotResult['receipt'];
  bot: Wb30BotSummary;
  config: Wb30BotConfigDraft;
}>;

export interface DirectoryService extends BotPolicyPort {
  readonly botPolicyPort: BotPolicyPort;
  readonly store: DirectoryStorePort;

  listBots(
    actor: Wb30ActorContext,
    query: GetBotsQuery,
  ): Promise<Wb30Result<GetBotsResult>>;

  listTemplates(
    actor: Wb30ActorContext,
    query?: Readonly<{ query?: string }>,
  ): Promise<Wb30Result<GetBotTemplatesResult>>;

  getBotOverview(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<GetBotOverviewResult>>;

  createBotPreview(
    actor: Wb30ActorContext,
    cmd: CreateBotPreviewCmd,
  ): Promise<Wb30Result<CreateBotPreviewResult>>;

  createBot(
    actor: Wb30ActorContext,
    cmd: CreateBotCmd,
  ): Promise<Wb30Result<CreateBotResult>>;

  pauseBot(
    actor: Wb30ActorContext,
    cmd: PauseBotCmd,
  ): Promise<Wb30Result<PauseBotResult>>;

  resumeBot(
    actor: Wb30ActorContext,
    cmd: ResumeBotCmd,
  ): Promise<Wb30Result<ResumeBotResult>>;

  copyBot(
    actor: Wb30ActorContext,
    cmd: CopyBotCmd,
  ): Promise<Wb30Result<CopyBotResult>>;

  /**
   * Independent structure update helper for testing/draft mutation without touching
   * Wave B's `/bots/:id/role` route.
   */
  updateBotDraftConfig(
    actor: Wb30ActorContext,
    cmd: UpdateBotDraftConfigCmd,
  ): Promise<Wb30Result<UpdateBotDraftConfigResult>>;

  listConfigGenerationRequests(
    actor: Wb30ActorContext,
  ): Promise<Wb30Result<readonly DirectoryConfigGenerationRequest[]>>;
}

const VALID_PREVIEW_MODES: ReadonlySet<string> = new Set<Wb30BotPreviewMode>([
  'description',
  'template',
  'blank',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function extractBaseCmd(input: Record<string, unknown>): Wb30Result<Wb30Cmd> {
  return parseCmd({
    operationId: readOwn(input, 'operationId'),
    space: readOwn(input, 'space'),
    expectedRevision: readOwn(input, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
  });
}

function isBotVisibleInSpace(
  bot: DirectoryBotRecord,
  actor: Wb30ActorContext,
  space: Wb30Space,
): boolean {
  if (bot.tenantId !== actor.tenantId) {
    return false;
  }
  if (!bot.allowedSpaces.some((s) => sameWb30Space(s, space))) {
    return false;
  }
  if (space.kind === 'personal') {
    return bot.ownerActorId === actor.actorId;
  }
  return true;
}

function toBotSummary(
  bot: DirectoryBotRecord,
  actor: Wb30ActorContext,
  space: Wb30Space,
): Wb30BotSummary {
  const evaluated = evaluateBotCapabilities({
    lifecycle: bot.lifecycle,
    runtime: bot.runtime,
    actorRole: actor.role,
    policyAuthorized: true,
  });

  return Object.freeze({
    botId: bot.botId,
    space: Object.freeze(structuredClone(space)),
    name: bot.name,
    responsibility: bot.responsibility,
    botRevision: bot.botRevision,
    policyEpoch: bot.policyEpoch,
    lifecycle: evaluated.lifecycle,
    runtime: evaluated.runtime,
    capabilities: evaluated.capabilities,
    updatedAt: bot.updatedAt,
  });
}

function toBotPolicyCheckResult(
  bot: DirectoryBotRecord,
  actor: Wb30ActorContext,
  space: Wb30Space,
): BotPolicyCheckResult {
  const evaluated = evaluateBotCapabilities({
    lifecycle: bot.lifecycle,
    runtime: bot.runtime,
    actorRole: actor.role,
    policyAuthorized: true,
  });

  return Object.freeze({
    botId: bot.botId,
    space: Object.freeze(structuredClone(space)),
    botRevision: bot.botRevision,
    permissionRevision: bot.permissionRevision,
    modelRevision: bot.modelRevision,
    knowledgeRevision: bot.knowledgeRevision,
    policyEpoch: bot.policyEpoch,
    lifecycle: evaluated.lifecycle,
    runtime: evaluated.runtime,
    capabilities: evaluated.capabilities,
    configuredModelId: bot.defaultModelId,
  });
}

function validateStringField(
  value: unknown,
  label: string,
  options: Readonly<{ required: boolean; minLength?: number; maxLength: number }>,
): Wb30Result<string> {
  if (value === undefined || value === null) {
    if (options.required) {
      return wb30Err('VALIDATION_ERROR', `${label} is required.`);
    }
    return wb30Ok('');
  }
  if (typeof value !== 'string') {
    return wb30Err('VALIDATION_ERROR', `${label} must be a string.`);
  }
  const trimmed = value.trim();
  const minLength = options.minLength ?? (options.required ? 1 : 0);
  if (trimmed.length < minLength) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label} must be at least ${minLength} character(s).`,
    );
  }
  if (trimmed.length > options.maxLength) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label} exceeds maximum length of ${options.maxLength}.`,
    );
  }
  return wb30Ok(trimmed);
}

function synthesizeOfflineConfigFromDescription(
  description: string,
  draft?: Partial<Wb30BotConfigDraft>,
): Wb30BotConfigDraft {
  const cleanDesc = description.trim();
  const snippet = cleanDesc.slice(0, 24).replace(/\s+/g, ' ');
  const suggestedName =
    draft?.name && draft.name.trim().length > 0
      ? draft.name.trim().slice(0, 120)
      : `草稿助手 · ${snippet || '自定义'}`;
  const suggestedResponsibility =
    draft?.responsibility && draft.responsibility.trim().length > 0
      ? draft.responsibility.trim().slice(0, 1000)
      : cleanDesc.slice(0, 240);
  const suggestedPrompt =
    draft?.systemPrompt && draft.systemPrompt.trim().length > 0
      ? draft.systemPrompt.trim().slice(0, 8000)
      : `仅基于用户提供的资料完成以下需求：${cleanDesc}。关键缺口先确认，不代发外部消息。`;
  const suggestedOutput =
    draft?.outputFormat && draft.outputFormat.trim().length > 0
      ? draft.outputFormat.trim().slice(0, 400)
      : '结论摘要 / 关键事项与待确认项';

  return Object.freeze({
    name: suggestedName,
    responsibility: suggestedResponsibility,
    systemPrompt: suggestedPrompt,
    outputFormat: suggestedOutput,
  });
}

function parseConfigDraft(
  raw: unknown,
  mode: Wb30BotPreviewMode,
): Wb30Result<Wb30BotConfigDraft> {
  const guard = assertNoForbiddenKeys(raw, 'config');
  if (!guard.ok) return guard;
  if (!isPlainRecord(raw)) {
    return wb30Err('VALIDATION_ERROR', 'config must be a plain object.');
  }

  const name = validateStringField(readOwn(raw, 'name'), 'config.name', {
    required: true,
    minLength: 1,
    maxLength: 120,
  });
  if (!name.ok) return name;

  const responsibility = validateStringField(
    readOwn(raw, 'responsibility'),
    'config.responsibility',
    {
      required: mode === 'blank',
      minLength: mode === 'blank' ? 1 : 0,
      maxLength: 1000,
    },
  );
  if (!responsibility.ok) return responsibility;

  const systemPrompt = validateStringField(
    readOwn(raw, 'systemPrompt'),
    'config.systemPrompt',
    {
      required: mode !== 'blank',
      minLength: mode !== 'blank' ? 1 : 0,
      maxLength: 8000,
    },
  );
  if (!systemPrompt.ok) return systemPrompt;

  const outputFormat = validateStringField(
    readOwn(raw, 'outputFormat'),
    'config.outputFormat',
    {
      required: true,
      minLength: 1,
      maxLength: 400,
    },
  );
  if (!outputFormat.ok) return outputFormat;

  return wb30Ok(
    Object.freeze({
      name: name.data,
      responsibility: responsibility.data,
      systemPrompt: systemPrompt.data,
      outputFormat: outputFormat.data,
    }),
  );
}

function parseOptionalPartialDraft(
  raw: unknown,
): Wb30Result<Partial<Wb30BotConfigDraft>> {
  if (raw === undefined || raw === null) {
    return wb30Ok({});
  }
  const guard = assertNoForbiddenKeys(raw, 'draft');
  if (!guard.ok) return guard;
  if (!isPlainRecord(raw)) {
    return wb30Err('VALIDATION_ERROR', 'draft must be a plain object.');
  }

  const out: {
    name?: string;
    responsibility?: string;
    systemPrompt?: string;
    outputFormat?: string;
  } = {};

  if (Object.hasOwn(raw, 'name') && raw.name !== undefined) {
    const res = validateStringField(raw.name, 'draft.name', {
      required: false,
      maxLength: 120,
    });
    if (!res.ok) return res;
    out.name = res.data;
  }
  if (Object.hasOwn(raw, 'responsibility') && raw.responsibility !== undefined) {
    const res = validateStringField(raw.responsibility, 'draft.responsibility', {
      required: false,
      maxLength: 1000,
    });
    if (!res.ok) return res;
    out.responsibility = res.data;
  }
  if (Object.hasOwn(raw, 'systemPrompt') && raw.systemPrompt !== undefined) {
    const res = validateStringField(raw.systemPrompt, 'draft.systemPrompt', {
      required: false,
      maxLength: 8000,
    });
    if (!res.ok) return res;
    out.systemPrompt = res.data;
  }
  if (Object.hasOwn(raw, 'outputFormat') && raw.outputFormat !== undefined) {
    const res = validateStringField(raw.outputFormat, 'draft.outputFormat', {
      required: false,
      maxLength: 400,
    });
    if (!res.ok) return res;
    out.outputFormat = res.data;
  }

  return wb30Ok(Object.freeze(out));
}

function sortSpacesDeterministically(spaces: readonly Wb30Space[]): readonly Wb30Space[] {
  return Object.freeze(
    [...spaces].sort((a, b) => {
      if (a.kind === 'personal' && b.kind === 'personal') return 0;
      if (a.kind === 'personal') return -1;
      if (b.kind === 'personal') return 1;
      return a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0;
    }),
  );
}

export function createDirectoryService(
  ports: DirectoryServicePorts,
): DirectoryService {
  const store: DirectoryStorePort = ports.store ?? new InMemoryDirectoryStore();
  const {
    authorize,
    operationStore,
    auditStore,
    outboxStore,
    clock,
    transactionRunner,
  } = ports;

  async function getBotPolicy(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space: Wb30Space }>,
  ): Promise<Wb30Result<BotPolicyCheckResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const guard = assertNoForbiddenKeys(input, 'getBotPolicy');
    if (!guard.ok) return guard;
    if (!isValidWb30Identifier(input.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }
    const spaceRes = parseSpace(input.space);
    if (!spaceRes.ok) return spaceRes;
    const space = spaceRes.data;

    const spaceAuth = await authorize(actor, space);
    if (!spaceAuth.ok) return spaceAuth;

    const bot = await store.getBot(actor.tenantId, input.botId);
    if (!bot || !isBotVisibleInSpace(bot, actor, space)) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${input.botId}" is not visible in the requested space.`,
      );
    }

    return wb30Ok(toBotPolicyCheckResult(bot, actor, space), 200);
  }

  async function assertCanStart(
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      space: Wb30Space;
      expectedBotRevision?: string | null;
    }>,
  ): Promise<Wb30Result<BotPolicyCheckResult>> {
    const policyRes = await getBotPolicy(actor, {
      botId: input.botId,
      space: input.space,
    });
    if (!policyRes.ok) return policyRes;

    const policy = policyRes.data;

    if (!isWriterRole(actor.role)) {
      return wb30Err(
        'READ_ONLY_ROLE',
        `Role "${actor.role}" is not permitted to start conversations or runs.`,
        {
          retryable: false,
          details: {
            botId: policy.botId,
            lifecycle: policy.lifecycle,
            runtime: policy.runtime,
            unavailableReason: 'read_only_role',
            canStart: false,
          },
        },
      );
    }

    if (
      input.expectedBotRevision !== undefined &&
      input.expectedBotRevision !== null
    ) {
      if (!isValidWb30Identifier(input.expectedBotRevision)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'expectedBotRevision must be a valid identifier.',
        );
      }
      if (policy.botRevision !== input.expectedBotRevision) {
        return wb30Err(
          'REVISION_CONFLICT',
          `Bot "${policy.botId}" revision "${input.expectedBotRevision}" is stale; current revision is "${policy.botRevision}".`,
          {
            currentRevision: policy.botRevision,
            retryable: false,
          },
        );
      }
    }

    if (!policy.capabilities.canStart) {
      const reason = policy.capabilities.unavailableReason ?? 'lifecycle_unknown_pending_verification';
      if (
        policy.lifecycle === 'paused' ||
        policy.lifecycle === 'deactivated' ||
        policy.lifecycle === 'draft'
      ) {
        return wb30Err(
          'FORBIDDEN',
          `Bot "${policy.botId}" cannot start new runs in lifecycle "${policy.lifecycle}".`,
          {
            retryable: false,
            details: {
              botId: policy.botId,
              lifecycle: policy.lifecycle,
              runtime: policy.runtime,
              unavailableReason: reason,
              canStart: false,
            },
          },
        );
      }
      if (policy.lifecycle === 'unknown' || policy.runtime === 'unknown') {
        return wb30Err(
          'LOCKED_PENDING_REVIEW',
          `Bot "${policy.botId}" status is pending verification (lifecycle="${policy.lifecycle}", runtime="${policy.runtime}").`,
          {
            retryable: false,
            details: {
              botId: policy.botId,
              lifecycle: policy.lifecycle,
              runtime: policy.runtime,
              unavailableReason: reason,
              canStart: false,
            },
          },
        );
      }
      // Active lifecycle but runtime is offline / blocked / error.
      return wb30Err(
        'CAPABILITY_UNSUPPORTED',
        `Bot "${policy.botId}" is active but currently unavailable (runtime="${policy.runtime}").`,
        {
          retryable: true,
          details: {
            botId: policy.botId,
            lifecycle: policy.lifecycle,
            runtime: policy.runtime,
            unavailableReason: reason,
            canStart: false,
          },
        },
      );
    }

    return wb30Ok(policy, 200);
  }

  async function listBots(
    actor: Wb30ActorContext,
    query: GetBotsQuery,
  ): Promise<Wb30Result<GetBotsResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const guard = assertNoForbiddenKeys(query, 'query');
    if (!guard.ok) return guard;
    if (!isPlainRecord(query)) {
      return wb30Err('VALIDATION_ERROR', 'query must be a plain object.');
    }

    const spaceRes = parseSpace(readOwn(query, 'space'));
    if (!spaceRes.ok) return spaceRes;
    const space = spaceRes.data;

    const spaceAuth = await authorize(actor, space);
    if (!spaceAuth.ok) return spaceAuth;

    const rawSearch = readOwn(query, 'query');
    if (rawSearch !== undefined && typeof rawSearch !== 'string') {
      return wb30Err('VALIDATION_ERROR', 'query.query must be a string.');
    }
    const normalizedSearch = rawSearch ? normalizeSearchText(rawSearch) : '';

    const allBots = await store.listBotsByTenant(actor.tenantId);
    const summaries: Wb30BotSummary[] = [];

    for (const bot of allBots) {
      if (!isBotVisibleInSpace(bot, actor, space)) {
        continue;
      }
      if (normalizedSearch.length > 0) {
        const nameMatch = normalizeSearchText(bot.name).includes(normalizedSearch);
        const respMatch = normalizeSearchText(bot.responsibility).includes(
          normalizedSearch,
        );
        if (!nameMatch && !respMatch) {
          continue;
        }
      }
      summaries.push(toBotSummary(bot, actor, space));
    }

    summaries.sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt > b.updatedAt ? -1 : 1;
      }
      return a.botId < b.botId ? -1 : a.botId > b.botId ? 1 : 0;
    });

    const frozenItems = Object.freeze(summaries);
    const counts = computeBotCounts(frozenItems);

    return wb30Ok(
      Object.freeze({
        space,
        items: frozenItems,
        counts,
      }),
      200,
    );
  }

  async function listTemplates(
    actor: Wb30ActorContext,
    query?: Readonly<{ query?: string }>,
  ): Promise<Wb30Result<GetBotTemplatesResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    if (query !== undefined) {
      const guard = assertNoForbiddenKeys(query, 'query');
      if (!guard.ok) return guard;
      if (query.query !== undefined && typeof query.query !== 'string') {
        return wb30Err('VALIDATION_ERROR', 'query must be a string.');
      }
    }

    const normalizedSearch = query?.query ? normalizeSearchText(query.query) : '';
    const allTemplates = await store.listTemplates(actor.tenantId);
    const filtered =
      normalizedSearch.length === 0
        ? allTemplates
        : Object.freeze(
            allTemplates.filter(
              (tpl) =>
                normalizeSearchText(tpl.name).includes(normalizedSearch) ||
                normalizeSearchText(tpl.summary).includes(normalizedSearch),
            ),
          );

    return wb30Ok(Object.freeze({ items: filtered }), 200);
  }

  async function getBotOverview(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<GetBotOverviewResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const guard = assertNoForbiddenKeys(input, 'overviewInput');
    if (!guard.ok) return guard;
    if (!isValidWb30Identifier(input.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }

    let requestedSpace: Wb30Space | null = null;
    if (input.space !== undefined && input.space !== null) {
      const parsed = parseSpace(input.space);
      if (!parsed.ok) return parsed;
      requestedSpace = parsed.data;
      const spaceAuth = await authorize(actor, requestedSpace);
      if (!spaceAuth.ok) return spaceAuth;
    }

    const bot = await store.getBot(actor.tenantId, input.botId);
    if (!bot) {
      return wb30Err('NOT_FOUND', `Bot "${input.botId}" was not found.`);
    }

    const visibleSpacesRaw: Wb30Space[] = [];
    for (const candidateSpace of bot.allowedSpaces) {
      if (
        candidateSpace.kind === 'personal' &&
        bot.ownerActorId !== actor.actorId
      ) {
        continue;
      }
      const spaceAuth = await authorize(actor, candidateSpace);
      if (spaceAuth.ok) {
        visibleSpacesRaw.push(candidateSpace);
      }
    }

    const visibleSpaces = sortSpacesDeterministically(visibleSpacesRaw);
    if (visibleSpaces.length === 0) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${input.botId}" is not visible to actor "${actor.actorId}".`,
      );
    }

    if (
      requestedSpace !== null &&
      !visibleSpaces.some((s) => sameWb30Space(s, requestedSpace))
    ) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${input.botId}" is not assigned to the requested space.`,
      );
    }

    const primarySpace =
      requestedSpace ??
      visibleSpaces.find((s) => sameWb30Space(s, bot.space)) ??
      visibleSpaces[0]!;

    const allConvs = await store.listConversationsForBot(actor.tenantId, bot.botId);
    const allWork = await store.listWorkForBot(actor.tenantId, bot.botId);

    const conversationsBySpace = Object.freeze(
      visibleSpaces.map((space) => {
        const items: Wb30BotOverviewConversation[] = allConvs
          .filter((conv) => {
            if (!sameWb30Space(conv.space, space)) return false;
            if (space.kind === 'personal' && conv.actorId !== actor.actorId) {
              return false;
            }
            return true;
          })
          .sort((a, b) =>
            a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0,
          )
          .map((conv) =>
            Object.freeze({
              conversationId: conv.conversationId,
              botId: conv.botId,
              space: Object.freeze(structuredClone(conv.space)),
              title: conv.title,
              updatedAt: conv.updatedAt,
            }),
          );
        return Object.freeze({
          space,
          conversations: Object.freeze(items),
        });
      }),
    );

    const workBySpace = Object.freeze(
      visibleSpaces.map((space) => {
        const items: Wb30BotOverviewWork[] = allWork
          .filter((work) => {
            if (!sameWb30Space(work.space, space)) return false;
            if (space.kind === 'personal' && work.actorId !== actor.actorId) {
              return false;
            }
            return true;
          })
          .sort((a, b) =>
            a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0,
          )
          .map((work) =>
            Object.freeze({
              workItemId: work.workItemId,
              conversationId: work.conversationId,
              messageId: work.messageId,
              botId: work.botId,
              space: Object.freeze(structuredClone(work.space)),
              title: work.title,
              revision: work.revision,
              updatedAt: work.updatedAt,
            }),
          );
        return Object.freeze({
          space,
          items: Object.freeze(items),
        });
      }),
    );

    return wb30Ok(
      Object.freeze({
        bot: toBotSummary(bot, actor, primarySpace),
        spaces: visibleSpaces,
        conversationsBySpace,
        workBySpace,
        defaultModelId: bot.defaultModelId,
        modelRevision: bot.modelRevision,
        permissionRevision: bot.permissionRevision,
        knowledgeRevision: bot.knowledgeRevision,
      }),
      200,
    );
  }

  async function createBotPreview(
    actor: Wb30ActorContext,
    cmd: CreateBotPreviewCmd,
  ): Promise<Wb30Result<CreateBotPreviewResult>> {
    const guard = assertNoForbiddenKeys(cmd, 'createBotPreview');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const rawMode = readOwn(cmd, 'mode');
    if (typeof rawMode !== 'string' || !VALID_PREVIEW_MODES.has(rawMode)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'mode must be one of "description", "template", or "blank".',
        { operationId: baseCmd.operationId },
      );
    }
    const mode = rawMode as Wb30BotPreviewMode;

    const rawRequestGen = readOwn(cmd, 'requestOfflineConfigGeneration');
    if (typeof rawRequestGen !== 'boolean') {
      return wb30Err(
        'VALIDATION_ERROR',
        'requestOfflineConfigGeneration must be a boolean.',
        { operationId: baseCmd.operationId },
      );
    }
    const requestOfflineConfigGeneration = rawRequestGen;

    const rawTemplateId = readOwn(cmd, 'templateId');
    let templateId: string | null = null;
    if (rawTemplateId !== undefined && rawTemplateId !== null) {
      if (!isValidWb30Identifier(rawTemplateId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'templateId must be null or a valid identifier.',
          { operationId: baseCmd.operationId },
        );
      }
      templateId = rawTemplateId;
    }

    const rawTemplateRev = readOwn(cmd, 'templateRevision');
    let templateRevision: string | null = null;
    if (rawTemplateRev !== undefined && rawTemplateRev !== null) {
      if (!isValidWb30Identifier(rawTemplateRev)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'templateRevision must be null or a valid identifier.',
          { operationId: baseCmd.operationId },
        );
      }
      templateRevision = rawTemplateRev;
    }

    const rawDescription = readOwn(cmd, 'description');
    let description: string | null = null;
    if (rawDescription !== undefined && rawDescription !== null) {
      if (typeof rawDescription !== 'string') {
        return wb30Err('VALIDATION_ERROR', 'description must be a string or null.', {
          operationId: baseCmd.operationId,
        });
      }
      description = rawDescription.trim();
    }

    const draftRes = parseOptionalPartialDraft(readOwn(cmd, 'draft'));
    if (!draftRes.ok) return draftRes;
    const draft = draftRes.data;

    if (mode === 'template' && templateId === null) {
      return wb30Err(
        'VALIDATION_ERROR',
        'templateId is required when mode is "template".',
        { operationId: baseCmd.operationId },
      );
    }
    if (mode === 'description' && (!description || description.length < 4)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'description must contain at least 4 characters when mode is "description".',
        { operationId: baseCmd.operationId },
      );
    }

    const canonicalPayload = {
      mode,
      templateId,
      templateRevision,
      description,
      draft,
      requestOfflineConfigGeneration,
    };

    return executeIdempotentCommand({
      actor,
      action: 'wb30.directory.preview.create',
      cmd: baseCmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        mode,
        templateId,
        requestOfflineConfigGeneration,
      },
      execute: async (tx, parsedCmd) => {
        if (parsedCmd.expectedRevision !== null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message: 'Creating a bot preview requires expectedRevision to be null.',
              retryable: false,
            },
          };
        }
        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Policy epoch is stale; refresh before creating preview.',
              retryable: false,
            },
          };
        }

        let resolvedConfig: Wb30BotConfigDraft;
        let resolvedTemplateRev: string | null = templateRevision;

        if (mode === 'template') {
          const tpl = await store.getTemplate(actor.tenantId, templateId!, tx);
          if (!tpl) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Template "${templateId}" was not found.`,
                retryable: false,
              },
            };
          }
          if (
            templateRevision !== null &&
            tpl.templateRevision !== templateRevision
          ) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Template revision "${templateRevision}" does not match current "${tpl.templateRevision}".`,
                retryable: false,
                currentRevision: tpl.templateRevision,
              },
              resourceId: tpl.templateId,
              revision: tpl.templateRevision,
            };
          }
          resolvedTemplateRev = tpl.templateRevision;
          resolvedConfig = Object.freeze({
            name: draft.name && draft.name.length > 0 ? draft.name : tpl.name,
            responsibility:
              draft.responsibility && draft.responsibility.length > 0
                ? draft.responsibility
                : tpl.summary,
            systemPrompt:
              draft.systemPrompt && draft.systemPrompt.length > 0
                ? draft.systemPrompt
                : tpl.systemPrompt,
            outputFormat:
              draft.outputFormat && draft.outputFormat.length > 0
                ? draft.outputFormat
                : tpl.outputFormat,
          });
        } else if (mode === 'description') {
          resolvedConfig = requestOfflineConfigGeneration
            ? synthesizeOfflineConfigFromDescription(description!, draft)
            : Object.freeze({
                name: draft.name ?? '',
                responsibility: draft.responsibility ?? description!.slice(0, 240),
                systemPrompt: draft.systemPrompt ?? '',
                outputFormat: draft.outputFormat ?? '',
              });
        } else {
          resolvedConfig = Object.freeze({
            name: draft.name ?? '',
            responsibility: draft.responsibility ?? '',
            systemPrompt: draft.systemPrompt ?? '',
            outputFormat: draft.outputFormat ?? '',
          });
        }

        const now = clock.nowIso();
        const previewId = `prev_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${wb30SpaceKey(parsedCmd.space)}`,
        ).slice(0, 24)}`;
        const previewRevision = 'prevrev-1';
        const configGenerationRequestId = requestOfflineConfigGeneration
          ? `cfgreq_${sha256Hex(
              `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${previewId}`,
            ).slice(0, 24)}`
          : null;

        await store.savePreview(
          {
            previewId,
            tenantId: actor.tenantId,
            actorId: actor.actorId,
            operationId: parsedCmd.operationId,
            space: parsedCmd.space,
            mode,
            templateId,
            templateRevision: resolvedTemplateRev,
            config: resolvedConfig,
            configGenerationRequested: requestOfflineConfigGeneration,
            configGenerationRequestId,
            consumedByBotId: null,
            createdAt: now,
          },
          tx,
        );

        // Strictly record independent configGenerationRequest ONLY when explicitly requested.
        if (requestOfflineConfigGeneration && configGenerationRequestId !== null) {
          await store.recordConfigGenerationRequest(
            {
              requestId: configGenerationRequestId,
              tenantId: actor.tenantId,
              actorId: actor.actorId,
              operationId: parsedCmd.operationId,
              previewId,
              space: parsedCmd.space,
              mode,
              createdAt: now,
            },
            tx,
          );
        }

        return {
          ok: true,
          resourceId: previewId,
          revision: previewRevision,
          httpStatus: 201,
          auditMetadata: {
            previewId,
            mode,
            configGenerationRequested: requestOfflineConfigGeneration,
            configGenerationRequestId,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              previewId,
              mode,
              config: resolvedConfig,
              configGenerationRequested: requestOfflineConfigGeneration,
              configGenerationRequestId,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.directory.preview.created',
              payload: {
                previewId,
                mode,
                configGenerationRequested: requestOfflineConfigGeneration,
                configGenerationRequestId,
              },
            },
          ],
        };
      },
    });
  }

  async function createBot(
    actor: Wb30ActorContext,
    cmd: CreateBotCmd,
  ): Promise<Wb30Result<CreateBotResult>> {
    const guard = assertNoForbiddenKeys(cmd, 'createBot');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const rawMode = readOwn(cmd, 'mode');
    if (typeof rawMode !== 'string' || !VALID_PREVIEW_MODES.has(rawMode)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'mode must be one of "description", "template", or "blank".',
        { operationId: baseCmd.operationId },
      );
    }
    const mode = rawMode as Wb30BotPreviewMode;

    const rawPreviewId = readOwn(cmd, 'previewId');
    let previewId: string | null = null;
    if (rawPreviewId !== undefined && rawPreviewId !== null) {
      if (!isValidWb30Identifier(rawPreviewId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'previewId must be null or a valid identifier.',
          { operationId: baseCmd.operationId },
        );
      }
      previewId = rawPreviewId;
    }

    const rawTemplateId = readOwn(cmd, 'templateId');
    let templateId: string | null = null;
    if (rawTemplateId !== undefined && rawTemplateId !== null) {
      if (!isValidWb30Identifier(rawTemplateId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'templateId must be null or a valid identifier.',
          { operationId: baseCmd.operationId },
        );
      }
      templateId = rawTemplateId;
    }

    const rawTemplateRev = readOwn(cmd, 'templateRevision');
    let templateRevision: string | null = null;
    if (rawTemplateRev !== undefined && rawTemplateRev !== null) {
      if (!isValidWb30Identifier(rawTemplateRev)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'templateRevision must be null or a valid identifier.',
          { operationId: baseCmd.operationId },
        );
      }
      templateRevision = rawTemplateRev;
    }

    const configRes = parseConfigDraft(readOwn(cmd, 'config'), mode);
    if (!configRes.ok) return configRes;
    const config = configRes.data;

    const canonicalPayload = {
      previewId,
      mode,
      templateId,
      templateRevision,
      config,
    };

    return executeIdempotentCommand({
      actor,
      action: 'wb30.directory.bot.create',
      cmd: baseCmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        mode,
        previewId,
        templateId,
      },
      execute: async (tx, parsedCmd) => {
        if (parsedCmd.expectedRevision !== null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message: 'Creating a new bot requires expectedRevision to be null.',
              retryable: false,
            },
          };
        }
        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Policy epoch is stale; refresh before saving bot.',
              retryable: false,
            },
          };
        }

        let resolvedTemplateId = templateId;
        let resolvedTemplateRev = templateRevision;

        if (previewId !== null) {
          const preview = await store.getPreview(actor.tenantId, previewId, tx);
          if (!preview || preview.actorId !== actor.actorId) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Preview "${previewId}" was not found for this actor.`,
                retryable: false,
              },
            };
          }
          if (!sameWb30Space(preview.space, parsedCmd.space)) {
            return {
              ok: false,
              error: {
                code: 'FORBIDDEN',
                httpStatus: 403,
                message: 'Preview belongs to a different space.',
                retryable: false,
              },
            };
          }
          if (preview.mode !== mode) {
            return {
              ok: false,
              error: {
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: `Preview mode "${preview.mode}" does not match create mode "${mode}".`,
                retryable: false,
              },
            };
          }
          if (preview.consumedByBotId !== null) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Preview "${previewId}" has already been consumed.`,
                retryable: false,
              },
              resourceId: preview.consumedByBotId,
            };
          }
          resolvedTemplateId = resolvedTemplateId ?? preview.templateId;
          resolvedTemplateRev = resolvedTemplateRev ?? preview.templateRevision;
        }

        if (mode === 'template') {
          if (resolvedTemplateId === null) {
            return {
              ok: false,
              error: {
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: 'templateId is required when creating a bot from template.',
                retryable: false,
              },
            };
          }
          const tpl = await store.getTemplate(
            actor.tenantId,
            resolvedTemplateId,
            tx,
          );
          if (!tpl) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Template "${resolvedTemplateId}" was not found.`,
                retryable: false,
              },
            };
          }
          if (
            resolvedTemplateRev !== null &&
            tpl.templateRevision !== resolvedTemplateRev
          ) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Template revision "${resolvedTemplateRev}" does not match current "${tpl.templateRevision}".`,
                retryable: false,
                currentRevision: tpl.templateRevision,
              },
              resourceId: tpl.templateId,
              revision: tpl.templateRevision,
            };
          }
          resolvedTemplateRev = tpl.templateRevision;
        }

        const canonical = canonicalBotName(config.name);
        if (canonical.length === 0) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message: 'Bot name cannot be empty after normalization.',
              retryable: false,
            },
          };
        }

        const duplicate = await store.findBotByCanonicalNameInSpace(
          actor.tenantId,
          parsedCmd.space,
          actor.actorId,
          canonical,
          undefined,
          tx,
        );
        if (duplicate) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `A bot with a conflicting name already exists in this space.`,
              retryable: false,
              details: { reason: 'duplicate_name' },
            },
          };
        }

        const now = clock.nowIso();
        const botId = `bot_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${wb30SpaceKey(parsedCmd.space)}`,
        ).slice(0, 24)}`;

        const newRecord: DirectoryBotRecord = Object.freeze({
          botId,
          tenantId: actor.tenantId,
          ownerActorId: actor.actorId,
          space: Object.freeze(structuredClone(parsedCmd.space)),
          allowedSpaces: Object.freeze([Object.freeze(structuredClone(parsedCmd.space))]),
          name: config.name,
          canonicalName: canonical,
          responsibility: config.responsibility,
          systemPrompt: config.systemPrompt,
          outputFormat: config.outputFormat,
          lifecycle: 'draft',
          runtime: 'idle',
          botVersion: 1,
          botRevision: 'botrev-1',
          permissionRevision: 'permrev-1',
          modelRevision: 'modelrev-1',
          knowledgeRevision: 'kbrev-1',
          policyEpoch: actor.policyEpoch,
          defaultModelId: 'offline-stub-default',
          sourceMode: mode,
          sourceTemplateId: resolvedTemplateId,
          sourceTemplateRevision: resolvedTemplateRev,
          sourcePreviewId: previewId,
          copiedFromBotId: null,
          credentials: Object.freeze([]),
          activeDelegations: Object.freeze([]),
          grantIds: Object.freeze([]),
          pausedReason: null,
          reauthorizedAt: null,
          createdByActorId: actor.actorId,
          createdAt: now,
          updatedAt: now,
        });

        await store.saveBot(newRecord, tx);

        if (previewId !== null) {
          const existingPreview = await store.getPreview(actor.tenantId, previewId, tx);
          if (existingPreview) {
            await store.savePreview(
              Object.freeze({ ...existingPreview, consumedByBotId: botId }),
              tx,
            );
          }
        }

        // Authoritative readback to confirm persisted revision before issuing receipt.
        const readback = await store.getBot(actor.tenantId, botId, tx);
        if (!readback) {
          throw new Error(`Directory readback failed after saving bot "${botId}".`);
        }

        const summary = toBotSummary(readback, actor, parsedCmd.space);
        return {
          ok: true,
          resourceId: readback.botId,
          revision: readback.botRevision,
          httpStatus: 201,
          auditMetadata: {
            botId: readback.botId,
            mode,
            sourceTemplateId: resolvedTemplateId,
            lifecycle: readback.lifecycle,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              bot: summary,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.directory.bot.created',
              payload: {
                botId: readback.botId,
                botRevision: readback.botRevision,
                mode,
                lifecycle: readback.lifecycle,
              },
            },
          ],
        };
      },
    });
  }

  async function pauseBot(
    actor: Wb30ActorContext,
    cmd: PauseBotCmd,
  ): Promise<Wb30Result<PauseBotResult>> {
    const guard = assertNoForbiddenKeys(cmd, 'pauseBot');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const botId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }

    const reasonRes = validateStringField(readOwn(cmd, 'reason'), 'reason', {
      required: true,
      minLength: 1,
      maxLength: 512,
    });
    if (!reasonRes.ok) return reasonRes;
    const reason = reasonRes.data;

    return executeIdempotentCommand({
      actor,
      action: 'wb30.directory.bot.pause',
      cmd: baseCmd,
      payload: { botId, reason },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: { botId },
      execute: async (tx, parsedCmd) => {
        if (parsedCmd.expectedRevision === null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message: 'pauseBot requires a non-null expectedRevision for optimistic locking.',
              retryable: false,
            },
          };
        }
        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Policy epoch is stale; refresh before pausing bot.',
              retryable: false,
            },
          };
        }

        const bot = await store.getBot(actor.tenantId, botId, tx);
        if (!bot || !isBotVisibleInSpace(bot, actor, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Bot "${botId}" was not found in the requested space.`,
              retryable: false,
            },
          };
        }

        if (bot.botRevision !== parsedCmd.expectedRevision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected revision "${parsedCmd.expectedRevision}" does not match current "${bot.botRevision}".`,
              retryable: false,
              currentRevision: bot.botRevision,
            },
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        const evaluated = evaluateBotCapabilities({
          lifecycle: bot.lifecycle,
          runtime: bot.runtime,
          actorRole: actor.role,
          policyAuthorized: true,
        });

        if (evaluated.lifecycle === 'unknown') {
          return {
            ok: false,
            error: {
              code: 'LOCKED_PENDING_REVIEW',
              httpStatus: 423,
              message: `Bot "${botId}" lifecycle is unknown and locked pending verification.`,
              retryable: false,
            },
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        if (!evaluated.capabilities.canPause) {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_UNSUPPORTED',
              httpStatus: 422,
              message: `Bot "${botId}" cannot be paused from lifecycle "${evaluated.lifecycle}".`,
              retryable: false,
            },
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        const externalRevoked = ports.onRevokeBotDelegations
          ? await ports.onRevokeBotDelegations(
              actor,
              { botId: bot.botId, space: parsedCmd.space, reason },
              tx,
            )
          : 0;
        const revokedDelegations = bot.activeDelegations.length + externalRevoked;

        const nextVersion = bot.botVersion + 1;
        const nextRevision = `botrev-${nextVersion}`;
        const now = clock.nowIso();

        const updated: DirectoryBotRecord = Object.freeze({
          ...bot,
          lifecycle: 'paused',
          botVersion: nextVersion,
          botRevision: nextRevision,
          activeDelegations: Object.freeze([]),
          pausedReason: reason,
          updatedAt: now,
        });

        await store.saveBot(updated, tx);

        const readback = await store.getBot(actor.tenantId, bot.botId, tx);
        if (!readback || readback.botRevision !== nextRevision) {
          throw new Error(`Directory readback failed after pausing bot "${bot.botId}".`);
        }

        const summary = toBotSummary(readback, actor, parsedCmd.space);
        const outboxEvents = [
          {
            eventType: 'wb30.directory.bot.paused',
            payload: {
              botId: readback.botId,
              botRevision: readback.botRevision,
              revokedDelegations,
            },
          },
          ...(revokedDelegations > 0
            ? [
                {
                  eventType: 'wb30.directory.delegations.revoked',
                  payload: {
                    botId: readback.botId,
                    revokedDelegations,
                  },
                },
              ]
            : []),
        ];

        return {
          ok: true,
          resourceId: readback.botId,
          revision: readback.botRevision,
          httpStatus: 200,
          auditMetadata: {
            botId: readback.botId,
            previousLifecycle: bot.lifecycle,
            nextLifecycle: readback.lifecycle,
            revokedDelegations,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              bot: summary,
              revokedDelegations,
            }),
          outboxEvents,
        };
      },
    });
  }

  async function resumeBot(
    actor: Wb30ActorContext,
    cmd: ResumeBotCmd,
  ): Promise<Wb30Result<ResumeBotResult>> {
    const guard = assertNoForbiddenKeys(cmd, 'resumeBot');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const botId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }

    const authorizationConfirmed = readOwn(cmd, 'authorizationConfirmed');
    if (authorizationConfirmed !== true) {
      return wb30Err(
        'VALIDATION_ERROR',
        'resumeBot requires explicit authorizationConfirmed: true.',
        { operationId: baseCmd.operationId },
      );
    }

    return executeIdempotentCommand({
      actor,
      action: 'wb30.directory.bot.resume',
      cmd: baseCmd,
      payload: { botId, authorizationConfirmed: true },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: { botId, authorizationConfirmed: true },
      execute: async (tx, parsedCmd) => {
        if (parsedCmd.expectedRevision === null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message: 'resumeBot requires a non-null expectedRevision for optimistic locking.',
              retryable: false,
            },
          };
        }
        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Policy epoch is stale; refresh before resuming bot.',
              retryable: false,
            },
          };
        }

        const bot = await store.getBot(actor.tenantId, botId, tx);
        if (!bot || !isBotVisibleInSpace(bot, actor, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Bot "${botId}" was not found in the requested space.`,
              retryable: false,
            },
          };
        }

        if (bot.botRevision !== parsedCmd.expectedRevision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected revision "${parsedCmd.expectedRevision}" does not match current "${bot.botRevision}".`,
              retryable: false,
              currentRevision: bot.botRevision,
            },
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        const evaluated = evaluateBotCapabilities({
          lifecycle: bot.lifecycle,
          runtime: bot.runtime,
          actorRole: actor.role,
          policyAuthorized: true,
        });

        if (evaluated.lifecycle === 'unknown') {
          return {
            ok: false,
            error: {
              code: 'LOCKED_PENDING_REVIEW',
              httpStatus: 423,
              message: `Bot "${botId}" lifecycle is unknown and locked pending verification.`,
              retryable: false,
            },
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        if (!evaluated.capabilities.canResume) {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_UNSUPPORTED',
              httpStatus: 422,
              message: `Bot "${botId}" cannot be resumed from lifecycle "${evaluated.lifecycle}".`,
              retryable: false,
            },
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        // Re-verify space & resume authorization inside transaction.
        const reauthSpace = await authorize(actor, parsedCmd.space);
        if (!reauthSpace.ok) {
          return {
            ok: false,
            error: reauthSpace.error,
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        if (ports.verifyResumeAuthorization) {
          const reauthBot = await ports.verifyResumeAuthorization(actor, {
            botId: bot.botId,
            space: parsedCmd.space,
            botRevision: bot.botRevision,
          });
          if (!reauthBot.ok) {
            return {
              ok: false,
              error: reauthBot.error,
              resourceId: bot.botId,
              revision: bot.botRevision,
            };
          }
        }

        const nextVersion = bot.botVersion + 1;
        const nextRevision = `botrev-${nextVersion}`;
        const reauthorizedAt = clock.nowIso();

        const updated: DirectoryBotRecord = Object.freeze({
          ...bot,
          lifecycle: 'active',
          botVersion: nextVersion,
          botRevision: nextRevision,
          // Old delegations stay revoked and NEVER auto-resume.
          activeDelegations: Object.freeze([]),
          pausedReason: null,
          reauthorizedAt,
          updatedAt: reauthorizedAt,
        });

        await store.saveBot(updated, tx);

        const readback = await store.getBot(actor.tenantId, bot.botId, tx);
        if (!readback || readback.botRevision !== nextRevision) {
          throw new Error(`Directory readback failed after resuming bot "${bot.botId}".`);
        }

        const summary = toBotSummary(readback, actor, parsedCmd.space);
        return {
          ok: true,
          resourceId: readback.botId,
          revision: readback.botRevision,
          httpStatus: 200,
          auditMetadata: {
            botId: readback.botId,
            previousLifecycle: bot.lifecycle,
            nextLifecycle: readback.lifecycle,
            reauthorizedAt,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              bot: summary,
              reauthorizedAt,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.directory.bot.resumed',
              payload: {
                botId: readback.botId,
                botRevision: readback.botRevision,
                reauthorizedAt,
              },
            },
          ],
        };
      },
    });
  }

  async function copyBot(
    actor: Wb30ActorContext,
    cmd: CopyBotCmd,
  ): Promise<Wb30Result<CopyBotResult>> {
    const guard = assertNoForbiddenKeys(cmd, 'copyBot');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const sourceBotId = readOwn(cmd, 'sourceBotId');
    if (!isValidWb30Identifier(sourceBotId)) {
      return wb30Err('VALIDATION_ERROR', 'sourceBotId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }

    const targetSpaceRes = parseSpace(readOwn(cmd, 'targetSpace'));
    if (!targetSpaceRes.ok) return targetSpaceRes;
    const targetSpace = targetSpaceRes.data;

    const nameRes = validateStringField(readOwn(cmd, 'name'), 'name', {
      required: true,
      minLength: 1,
      maxLength: 128,
    });
    if (!nameRes.ok) return nameRes;
    const copyName = nameRes.data;

    const inheritance = readOwn(cmd, 'inheritance');
    if (inheritance !== 'structure_only') {
      return wb30Err(
        'VALIDATION_ERROR',
        'copyBot strictly requires inheritance: "structure_only".',
        { operationId: baseCmd.operationId },
      );
    }

    return executeIdempotentCommand({
      actor,
      action: 'wb30.directory.bot.copy',
      cmd: baseCmd,
      payload: {
        sourceBotId,
        targetSpace,
        name: copyName,
        inheritance: 'structure_only',
      },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        sourceBotId,
        targetSpaceKind: targetSpace.kind,
        inheritance: 'structure_only',
      },
      execute: async (tx, parsedCmd) => {
        const recheckTarget = await authorize(actor, targetSpace);
        if (!recheckTarget.ok) {
          return { ok: false, error: recheckTarget.error };
        }
        if (parsedCmd.expectedRevision === null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message:
                'copyBot requires a non-null expectedRevision matching the source bot version.',
              retryable: false,
            },
          };
        }
        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Policy epoch is stale; refresh before copying bot.',
              retryable: false,
            },
          };
        }

        const sourceBot = await store.getBot(actor.tenantId, sourceBotId, tx);
        if (!sourceBot || !isBotVisibleInSpace(sourceBot, actor, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Source bot "${sourceBotId}" was not found in the requested space.`,
              retryable: false,
            },
          };
        }

        if (sourceBot.botRevision !== parsedCmd.expectedRevision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected revision "${parsedCmd.expectedRevision}" does not match current "${sourceBot.botRevision}".`,
              retryable: false,
              currentRevision: sourceBot.botRevision,
            },
            resourceId: sourceBot.botId,
            revision: sourceBot.botRevision,
          };
        }

        const evaluated = evaluateBotCapabilities({
          lifecycle: sourceBot.lifecycle,
          runtime: sourceBot.runtime,
          actorRole: actor.role,
          policyAuthorized: true,
        });

        if (evaluated.lifecycle === 'unknown') {
          return {
            ok: false,
            error: {
              code: 'LOCKED_PENDING_REVIEW',
              httpStatus: 423,
              message: `Source bot "${sourceBotId}" lifecycle is unknown and locked pending verification.`,
              retryable: false,
            },
            resourceId: sourceBot.botId,
            revision: sourceBot.botRevision,
          };
        }

        if (!evaluated.capabilities.canCopy) {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_UNSUPPORTED',
              httpStatus: 422,
              message: `Source bot "${sourceBotId}" cannot be copied.`,
              retryable: false,
            },
            resourceId: sourceBot.botId,
            revision: sourceBot.botRevision,
          };
        }

        const canonical = canonicalBotName(copyName);
        if (canonical.length === 0) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message: 'Copied bot name cannot be empty after normalization.',
              retryable: false,
            },
          };
        }

        const duplicate = await store.findBotByCanonicalNameInSpace(
          actor.tenantId,
          targetSpace,
          actor.actorId,
          canonical,
          undefined,
          tx,
        );
        if (duplicate) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'A bot with a conflicting name already exists in the target space.',
              retryable: false,
              details: { reason: 'duplicate_name' },
            },
          };
        }

        const now = clock.nowIso();
        const newBotId = `bot_copy_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${sourceBot.botId}:${wb30SpaceKey(targetSpace)}`,
        ).slice(0, 20)}`;

        // Strictly structure-only copy: credentials, delegations, history, and grants are ALWAYS empty (0).
        const copiedRecord: DirectoryBotRecord = Object.freeze({
          botId: newBotId,
          tenantId: actor.tenantId,
          ownerActorId: actor.actorId,
          space: Object.freeze(structuredClone(targetSpace)),
          allowedSpaces: Object.freeze([Object.freeze(structuredClone(targetSpace))]),
          name: copyName,
          canonicalName: canonical,
          responsibility: sourceBot.responsibility,
          systemPrompt: sourceBot.systemPrompt,
          outputFormat: sourceBot.outputFormat,
          lifecycle: 'draft',
          runtime: 'idle',
          botVersion: 1,
          botRevision: 'botrev-1',
          permissionRevision: 'permrev-1',
          modelRevision: 'modelrev-1',
          knowledgeRevision: 'kbrev-1',
          policyEpoch: actor.policyEpoch,
          defaultModelId: sourceBot.defaultModelId,
          sourceMode: 'copy',
          sourceTemplateId: sourceBot.sourceTemplateId,
          sourceTemplateRevision: sourceBot.sourceTemplateRevision,
          sourcePreviewId: null,
          copiedFromBotId: sourceBot.botId,
          credentials: Object.freeze([]),
          activeDelegations: Object.freeze([]),
          grantIds: Object.freeze([]),
          pausedReason: null,
          reauthorizedAt: null,
          createdByActorId: actor.actorId,
          createdAt: now,
          updatedAt: now,
        });

        await store.saveBot(copiedRecord, tx);

        const readback = await store.getBot(actor.tenantId, newBotId, tx);
        if (!readback) {
          throw new Error(`Directory readback failed after copying bot "${newBotId}".`);
        }

        const summary = toBotSummary(readback, actor, targetSpace);
        return {
          ok: true,
          resourceId: readback.botId,
          revision: readback.botRevision,
          httpStatus: 201,
          auditMetadata: {
            sourceBotId: sourceBot.botId,
            newBotId: readback.botId,
            copiedCredentialsCount: 0,
            copiedDelegationsCount: 0,
            copiedHistoryCount: 0,
            copiedGrantsCount: 0,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              bot: summary,
              copiedCredentialsCount: 0 as const,
              copiedDelegationsCount: 0 as const,
              copiedHistoryCount: 0 as const,
              copiedGrantsCount: 0 as const,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.directory.bot.copied',
              payload: {
                sourceBotId: sourceBot.botId,
                newBotId: readback.botId,
                copiedCredentialsCount: 0,
                copiedDelegationsCount: 0,
                copiedHistoryCount: 0,
                copiedGrantsCount: 0,
              },
            },
          ],
        };
      },
    });
  }

  async function updateBotDraftConfig(
    actor: Wb30ActorContext,
    cmd: UpdateBotDraftConfigCmd,
  ): Promise<Wb30Result<UpdateBotDraftConfigResult>> {
    const guard = assertNoForbiddenKeys(cmd, 'updateBotDraftConfig');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const botId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }

    const patchRes = parseOptionalPartialDraft(readOwn(cmd, 'config'));
    if (!patchRes.ok) return patchRes;
    const patch = patchRes.data;

    return executeIdempotentCommand({
      actor,
      action: 'wb30.directory.bot.update_draft',
      cmd: baseCmd,
      payload: { botId, config: patch },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: { botId },
      execute: async (tx, parsedCmd) => {
        if (parsedCmd.expectedRevision === null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message: 'updateBotDraftConfig requires a non-null expectedRevision.',
              retryable: false,
            },
          };
        }
        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Policy epoch is stale; refresh before updating bot.',
              retryable: false,
            },
          };
        }

        const bot = await store.getBot(actor.tenantId, botId, tx);
        if (!bot || !isBotVisibleInSpace(bot, actor, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Bot "${botId}" was not found in the requested space.`,
              retryable: false,
            },
          };
        }

        if (bot.botRevision !== parsedCmd.expectedRevision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected revision "${parsedCmd.expectedRevision}" does not match current "${bot.botRevision}".`,
              retryable: false,
              currentRevision: bot.botRevision,
            },
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        const evaluated = evaluateBotCapabilities({
          lifecycle: bot.lifecycle,
          runtime: bot.runtime,
          actorRole: actor.role,
          policyAuthorized: true,
        });

        if (!evaluated.capabilities.canEdit) {
          const error: Wb30Error =
            evaluated.lifecycle === 'unknown'
              ? {
                  code: 'LOCKED_PENDING_REVIEW',
                  httpStatus: 423,
                  message: `Bot "${botId}" is locked pending verification.`,
                  retryable: false,
                }
              : {
                  code: 'CAPABILITY_UNSUPPORTED',
                  httpStatus: 422,
                  message: `Bot "${botId}" cannot be edited in lifecycle "${evaluated.lifecycle}".`,
                  retryable: false,
                };
          return {
            ok: false,
            error,
            resourceId: bot.botId,
            revision: bot.botRevision,
          };
        }

        const nextName =
          patch.name !== undefined && patch.name.length > 0 ? patch.name : bot.name;
        const nextCanonical = canonicalBotName(nextName);
        if (nextCanonical !== bot.canonicalName) {
          const dup = await store.findBotByCanonicalNameInSpace(
            actor.tenantId,
            parsedCmd.space,
            actor.actorId,
            nextCanonical,
            bot.botId,
            tx,
          );
          if (dup) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: 'A bot with a conflicting name already exists in this space.',
                retryable: false,
                details: { reason: 'duplicate_name' },
              },
            };
          }
        }

        const nextVersion = bot.botVersion + 1;
        const nextRevision = `botrev-${nextVersion}`;
        const now = clock.nowIso();

        const updated: DirectoryBotRecord = Object.freeze({
          ...bot,
          name: nextName,
          canonicalName: nextCanonical,
          responsibility:
            patch.responsibility !== undefined
              ? patch.responsibility
              : bot.responsibility,
          systemPrompt:
            patch.systemPrompt !== undefined ? patch.systemPrompt : bot.systemPrompt,
          outputFormat:
            patch.outputFormat !== undefined ? patch.outputFormat : bot.outputFormat,
          botVersion: nextVersion,
          botRevision: nextRevision,
          updatedAt: now,
        });

        await store.saveBot(updated, tx);

        const readback = await store.getBot(actor.tenantId, bot.botId, tx);
        if (!readback || readback.botRevision !== nextRevision) {
          throw new Error(`Directory readback failed after updating bot "${bot.botId}".`);
        }

        const summary = toBotSummary(readback, actor, parsedCmd.space);
        const configSnapshot: Wb30BotConfigDraft = Object.freeze({
          name: readback.name,
          responsibility: readback.responsibility,
          systemPrompt: readback.systemPrompt,
          outputFormat: readback.outputFormat,
        });

        return {
          ok: true,
          resourceId: readback.botId,
          revision: readback.botRevision,
          httpStatus: 200,
          auditMetadata: {
            botId: readback.botId,
            botRevision: readback.botRevision,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              bot: summary,
              config: configSnapshot,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.directory.bot.updated',
              payload: {
                botId: readback.botId,
                botRevision: readback.botRevision,
              },
            },
          ],
        };
      },
    });
  }

  async function listConfigGenerationRequests(
    actor: Wb30ActorContext,
  ): Promise<Wb30Result<readonly DirectoryConfigGenerationRequest[]>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;
    const all = await store.listConfigGenerationRequests(actor.tenantId);
    const mine = Object.freeze(all.filter((req) => req.actorId === actor.actorId));
    return wb30Ok(mine, 200);
  }

  const botPolicyPort: BotPolicyPort = Object.freeze({
    getBotPolicy,
    assertCanStart,
  });

  return Object.freeze({
    botPolicyPort,
    store,
    getBotPolicy,
    assertCanStart,
    listBots,
    listTemplates,
    getBotOverview,
    createBotPreview,
    createBot,
    pauseBot,
    resumeBot,
    copyBot,
    updateBotDraftConfig,
    listConfigGenerationRequests,
  });
}
