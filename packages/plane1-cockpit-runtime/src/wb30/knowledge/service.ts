/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B4 Knowledge Domain Service & Full `KnowledgeRefPort` Implementation.
 *
 * Security & correctness invariants:
 * 1. Partitioned `knowledgeRevision` with optimistic locking (independent of bot/permission/model revisions).
 * 2. Library linking NEVER expands original library ACLs: every link mutation AND every read /
 *    `KnowledgeRefPort.listConfirmedKnowledge` re-verifies the caller's live library read permission.
 * 3. Preference candidates require readable `sourceRef` + bot configuration permission and ALWAYS start
 *    in `state: 'pending'`; `effectivePreferenceIds` stays strictly empty until explicitly confirmed.
 * 4. Confirming a preference binds it strictly to `(botId, scope)` (matching `sourceRef.space`);
 *    cross-project, cross-bot, and cross-actor personal leakage are strictly zero.
 * 5. Revoking a preference immediately marks `state: 'revoked'`, invalidates retrieval caches,
 *    empties `effectivePreferenceIds` & `KnowledgeRefPort` results, and permanently preserves
 *    `sourceRef` + `sourceVersion` in both the preference record and append-only `wb30_bot_preference_audit`.
 */

import {
  wb30Err,
  wb30Ok,
  type ConfirmBotPreferenceCmd,
  type CreateBotPreferenceCmd,
  type CreateBotPreferenceResult,
  type GetBotKnowledgeResult,
  type PatchBotKnowledgeCmd,
  type PatchBotKnowledgeResult,
  type RevokeBotPreferenceCmd,
  type UpdateBotPreferenceStateResult,
  type Wb30ActorContext,
  type Wb30BotLibraryRef,
  type Wb30BotPreferenceRecord,
  type Wb30Cmd,
  type Wb30KnowledgeContextRef,
  type Wb30PreferenceState,
  type Wb30Result,
  type Wb30Space,
} from '../core/contracts.ts';
import {
  executeIdempotentCommand,
  type Wb30AuthorizeFn,
} from '../core/idempotency.ts';
import type {
  AuditPort,
  BotPolicyPort,
  ClockPort,
  ConfirmedKnowledgeItem,
  KnowledgeRefPort,
  OperationStorePort,
  OutboxPort,
  ThreadReadPort,
  TransactionRunnerPort,
  Wb30TransactionContext,
} from '../core/ports.ts';
import {
  isValidWb30Identifier,
  parseCmd,
  parseRef,
  parseSpace,
  sha256Hex,
} from '../core/schema.ts';
import {
  InMemoryKnowledgeStore,
  assertSafeKnowledgeInput,
  sameWb30Ref,
  sameWb30Space,
  wb30SpaceKey,
  type BotKnowledgeLinkRecord,
  type BotPreferenceAuditRecord,
  type KnowledgeBotRecord,
  type KnowledgeLibraryAclPort,
  type KnowledgeSourceReadPort,
  type KnowledgeStorePort,
  type StoredBotPreferenceRecord,
} from './store.ts';

// ---------------------------------------------------------------------------
// Service Ports & Extended Projection Types
// ---------------------------------------------------------------------------

export interface KnowledgeServicePorts {
  readonly authorize: Wb30AuthorizeFn;
  readonly operationStore: OperationStorePort;
  readonly auditStore: AuditPort;
  readonly outboxStore: OutboxPort;
  readonly clock: ClockPort;
  readonly transactionRunner: TransactionRunnerPort;
  readonly store?: KnowledgeStorePort;
  readonly libraryAclPort?: KnowledgeLibraryAclPort;
  readonly sourceReadPort?: KnowledgeSourceReadPort;
  /**
   * Optional A1 -> B4 thread read port used to verify cited `sourceRef` readability
   * when `sourceReadPort` is not explicitly overridden.
   */
  readonly threadReadPort?: ThreadReadPort;
  /**
   * Optional A4 -> B4 bot policy port used to verify bot visibility and `capabilities.canEdit`.
   */
  readonly botPolicyPort?: BotPolicyPort;
  /**
   * Optional fine-grained bot configuration authorization check.
   */
  readonly canConfigureBot?: (
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space: Wb30Space }>,
  ) => Promise<Wb30Result<void>>;
}

/**
 * Extends the frozen `GetBotKnowledgeResult` with authoritative effective ID projections
 * (`effectivePreferenceIds` is strictly `[]` before confirmation and after revoke).
 */
export type GetBotKnowledgeProjectionResult = GetBotKnowledgeResult &
  Readonly<{
    effectivePreferenceIds: readonly string[];
    effectiveLibraryIds: readonly string[];
  }>;

export type GetBotPreferenceAuditResult = Readonly<{
  botId: string;
  knowledgeRevision: string;
  entries: readonly BotPreferenceAuditRecord[];
}>;

export type KnowledgeCacheStats = Readonly<{
  entries: number;
  hits: number;
  misses: number;
  invalidations: number;
}>;

export interface KnowledgeService extends KnowledgeRefPort {
  readonly knowledgeRefPort: KnowledgeRefPort;
  readonly store: KnowledgeStorePort;

  getBotKnowledge(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<GetBotKnowledgeProjectionResult>>;

  patchBotKnowledge(
    actor: Wb30ActorContext,
    cmd: PatchBotKnowledgeCmd,
  ): Promise<Wb30Result<PatchBotKnowledgeResult>>;

  createPreference(
    actor: Wb30ActorContext,
    cmd: CreateBotPreferenceCmd,
  ): Promise<Wb30Result<CreateBotPreferenceResult>>;

  confirmPreference(
    actor: Wb30ActorContext,
    cmd: ConfirmBotPreferenceCmd,
  ): Promise<Wb30Result<UpdateBotPreferenceStateResult>>;

  revokePreference(
    actor: Wb30ActorContext,
    cmd: RevokeBotPreferenceCmd,
  ): Promise<Wb30Result<UpdateBotPreferenceStateResult>>;

  listPreferenceAudit(
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      preferenceId?: string;
      space?: Wb30Space | null;
    }>,
  ): Promise<Wb30Result<GetBotPreferenceAuditResult>>;

  getCacheStats(): KnowledgeCacheStats;
}

// ---------------------------------------------------------------------------
// Strict Runtime Validation Helpers
// ---------------------------------------------------------------------------

const LIBRARY_REF_KEYS: ReadonlySet<string> = new Set([
  'libraryId',
  'revision',
  'scope',
  'label',
]);

const PATCH_KNOWLEDGE_CMD_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'expectedKnowledgeRevision',
  'libraryRefs',
]);

const CREATE_PREFERENCE_CMD_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'expectedKnowledgeRevision',
  'sourceRef',
  'sourceVersion',
  'excerpt',
]);

const CONFIRM_OR_REVOKE_CMD_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'preferenceId',
  'expectedKnowledgeRevision',
  'scope',
]);

const MAX_EXCERPT_LENGTH = 1000;
const MAX_LIBRARY_LABEL_LENGTH = 200;
const MAX_LIBRARY_LINKS_PER_SPACE = 64;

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

function isWriterRole(role: Wb30ActorContext['role']): boolean {
  return role === 'owner' || role === 'member';
}

function extractBaseCmd(input: Record<string, unknown>): Wb30Result<Wb30Cmd> {
  return parseCmd({
    operationId: readOwn(input, 'operationId'),
    space: readOwn(input, 'space'),
    expectedRevision: readOwn(input, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
  });
}

function validateAllowedOwnKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): Wb30Result<void> {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains unexpected key "${key}".`,
      );
    }
  }
  return wb30Ok(undefined);
}

function parseLibraryRef(
  raw: unknown,
  index: number,
): Wb30Result<Wb30BotLibraryRef> {
  const guard = assertSafeKnowledgeInput(raw, `libraryRefs[${index}]`);
  if (!guard.ok) return guard;
  if (!isPlainRecord(raw)) {
    return wb30Err(
      'VALIDATION_ERROR',
      `libraryRefs[${index}] must be a plain object.`,
    );
  }
  const keyCheck = validateAllowedOwnKeys(
    raw,
    LIBRARY_REF_KEYS,
    `libraryRefs[${index}]`,
  );
  if (!keyCheck.ok) return keyCheck;

  const libraryId = readOwn(raw, 'libraryId');
  if (!isValidWb30Identifier(libraryId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      `libraryRefs[${index}].libraryId must be a valid identifier.`,
    );
  }
  const revision = readOwn(raw, 'revision');
  if (!isValidWb30Identifier(revision)) {
    return wb30Err(
      'VALIDATION_ERROR',
      `libraryRefs[${index}].revision must be a valid identifier.`,
    );
  }
  const scopeRes = parseSpace(readOwn(raw, 'scope'));
  if (!scopeRes.ok) return scopeRes;

  const label = readOwn(raw, 'label');
  if (
    typeof label !== 'string' ||
    label.trim().length === 0 ||
    label.trim().length > MAX_LIBRARY_LABEL_LENGTH
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      `libraryRefs[${index}].label must be a non-empty string (<= ${MAX_LIBRARY_LABEL_LENGTH} chars).`,
    );
  }

  return wb30Ok(
    Object.freeze({
      libraryId,
      revision,
      scope: scopeRes.data,
      label: label.trim(),
    }),
  );
}

function parseLibraryRefsArray(
  raw: unknown,
): Wb30Result<readonly Wb30BotLibraryRef[]> {
  if (!Array.isArray(raw)) {
    return wb30Err('VALIDATION_ERROR', 'libraryRefs must be an array.');
  }
  if (raw.length > MAX_LIBRARY_LINKS_PER_SPACE) {
    return wb30Err(
      'VALIDATION_ERROR',
      `libraryRefs exceeds maximum of ${MAX_LIBRARY_LINKS_PER_SPACE} entries per space.`,
    );
  }
  const parsed: Wb30BotLibraryRef[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const itemRes = parseLibraryRef(raw[i], i);
    if (!itemRes.ok) return itemRes;
    if (seenIds.has(itemRes.data.libraryId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `Duplicate libraryId "${itemRes.data.libraryId}" in libraryRefs.`,
      );
    }
    seenIds.add(itemRes.data.libraryId);
    parsed.push(itemRes.data);
  }
  return wb30Ok(Object.freeze(parsed));
}

function parseKnowledgeContextRefs(
  raw: unknown,
): Wb30Result<readonly Wb30KnowledgeContextRef[] | undefined> {
  if (raw === undefined) {
    return wb30Ok(undefined);
  }
  if (!Array.isArray(raw)) {
    return wb30Err('VALIDATION_ERROR', 'requestedRefs must be an array.');
  }
  const allowedKeys: ReadonlySet<string> = new Set([
    'knowledgeId',
    'revision',
    'scope',
  ]);
  const out: Wb30KnowledgeContextRef[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    const guard = assertSafeKnowledgeInput(item, `requestedRefs[${i}]`);
    if (!guard.ok) return guard;
    if (!isPlainRecord(item)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `requestedRefs[${i}] must be a plain object.`,
      );
    }
    const keyCheck = validateAllowedOwnKeys(
      item,
      allowedKeys,
      `requestedRefs[${i}]`,
    );
    if (!keyCheck.ok) return keyCheck;
    const knowledgeId = readOwn(item, 'knowledgeId');
    const revision = readOwn(item, 'revision');
    if (!isValidWb30Identifier(knowledgeId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `requestedRefs[${i}].knowledgeId must be a valid identifier.`,
      );
    }
    if (!isValidWb30Identifier(revision)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `requestedRefs[${i}].revision must be a valid identifier.`,
      );
    }
    const scopeRes = parseSpace(readOwn(item, 'scope'));
    if (!scopeRes.ok) return scopeRes;
    out.push(
      Object.freeze({
        knowledgeId,
        revision,
        scope: scopeRes.data,
      }),
    );
  }
  return wb30Ok(Object.freeze(out));
}

function toPreferenceDto(
  stored: StoredBotPreferenceRecord,
): Wb30BotPreferenceRecord {
  return Object.freeze({
    preferenceId: stored.preferenceId,
    state: stored.state,
    scope: Object.freeze(structuredClone(stored.scope)),
    sourceRef: Object.freeze(structuredClone(stored.sourceRef)),
    sourceVersion: stored.sourceVersion,
    excerpt: stored.excerpt,
    revision: stored.revision,
    updatedAt: stored.updatedAt,
  });
}

function toConfirmedPreferenceItem(
  stored: StoredBotPreferenceRecord,
): ConfirmedKnowledgeItem {
  return Object.freeze({
    knowledgeId: stored.preferenceId,
    kind: 'preference',
    revision: stored.revision,
    scope: Object.freeze(structuredClone(stored.scope)),
    label: stored.sourceTitle || stored.preferenceId,
    excerpt: stored.excerpt,
    sourceRef: Object.freeze(structuredClone(stored.sourceRef)),
  });
}

function isLibraryAclPort(value: unknown): value is KnowledgeLibraryAclPort {
  return (
    typeof value === 'object' &&
    value !== null &&
    'checkLibraryRead' in value &&
    typeof (value as KnowledgeLibraryAclPort).checkLibraryRead === 'function'
  );
}

function isSourceReadPort(value: unknown): value is KnowledgeSourceReadPort {
  return (
    typeof value === 'object' &&
    value !== null &&
    'verifySourceReadable' in value &&
    typeof (value as KnowledgeSourceReadPort).verifySourceReadable === 'function'
  );
}

function buildThreadSourceReadPort(
  threadReadPort: ThreadReadPort,
): KnowledgeSourceReadPort {
  return {
    async verifySourceReadable(actor, input) {
      const msgRes = await threadReadPort.getMessageByRef(actor, input.sourceRef);
      if (!msgRes.ok) return msgRes;
      if (!sameWb30Ref(msgRes.data.ref, input.sourceRef)) {
        return wb30Err(
          'FORBIDDEN',
          'Resolved source message ref does not match cited sourceRef.',
        );
      }
      if (msgRes.data.ref.revision !== input.sourceVersion) {
        return wb30Err(
          'REVISION_CONFLICT',
          `Cited sourceVersion "${input.sourceVersion}" does not match message revision "${msgRes.data.ref.revision}".`,
          { currentRevision: msgRes.data.ref.revision, retryable: false },
        );
      }
      return wb30Ok(
        Object.freeze({
          sourceRef: msgRes.data.ref,
          sourceVersion: input.sourceVersion,
          title: `消息 ${msgRes.data.ref.conversationId}/${msgRes.data.ref.messageId}`,
        }),
        200,
      );
    },
  };
}

function parseVersionNumber(revision: string): number {
  const match = /(\d+)$/.exec(revision);
  if (!match) return 1;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
}

function nextKnowledgeRevision(
  currentVersion: number,
): Readonly<{ version: number; revision: string }> {
  const nextVersion = currentVersion + 1;
  return Object.freeze({
    version: nextVersion,
    revision: `kbrev-${nextVersion}`,
  });
}

function makePreferenceAuditId(params: {
  tenantId: string;
  botId: string;
  preferenceId: string;
  action: BotPreferenceAuditRecord['action'];
  operationId: string;
  preferenceRevision: string;
  createdAt: string;
}): string {
  return `kbaud_${sha256Hex(
    `${params.tenantId}:${params.botId}:${params.preferenceId}:${params.action}:${params.operationId}:${params.preferenceRevision}:${params.createdAt}`,
  ).slice(0, 24)}`;
}

// ---------------------------------------------------------------------------
// Service Factory
// ---------------------------------------------------------------------------

export function createKnowledgeService(
  ports: KnowledgeServicePorts,
): KnowledgeService {
  const store: KnowledgeStorePort = ports.store ?? new InMemoryKnowledgeStore();
  const {
    authorize,
    operationStore,
    auditStore,
    outboxStore,
    clock,
    transactionRunner,
    botPolicyPort,
    canConfigureBot,
  } = ports;

  const libraryAclPort: KnowledgeLibraryAclPort =
    ports.libraryAclPort ??
    (isLibraryAclPort(store)
      ? store
      : {
          async checkLibraryRead() {
            return wb30Err(
              'FORBIDDEN',
              'No KnowledgeLibraryAclPort is configured; library reads fail closed.',
            );
          },
        });

  const sourceReadPort: KnowledgeSourceReadPort =
    ports.sourceReadPort ??
    (ports.threadReadPort
      ? buildThreadSourceReadPort(ports.threadReadPort)
      : isSourceReadPort(store)
        ? store
        : {
            async verifySourceReadable() {
              return wb30Err(
                'FORBIDDEN',
                'No KnowledgeSourceReadPort is configured; source checks fail closed.',
              );
            },
          });

  // Retrieval projection cache for confirmed preferences ONLY (never caches library ACLs).
  // Key: tenantId \0 actorPartition \0 botId \0 spaceKey \0 knowledgeRevision
  const confirmedPrefCache = new Map<string, readonly ConfirmedKnowledgeItem[]>();
  let cacheHits = 0;
  let cacheMisses = 0;
  let cacheInvalidations = 0;

  function invalidateBotCache(tenantId: string, botId: string): void {
    const marker = `\u0000${botId}\u0000`;
    let removed = false;
    for (const key of Array.from(confirmedPrefCache.keys())) {
      if (key.startsWith(`${tenantId}\u0000`) && key.includes(marker)) {
        confirmedPrefCache.delete(key);
        removed = true;
      }
    }
    if (removed) {
      cacheInvalidations += 1;
    }
  }

  function clearAllCache(): void {
    if (confirmedPrefCache.size > 0) {
      confirmedPrefCache.clear();
      cacheInvalidations += 1;
    }
  }

  if (store instanceof InMemoryKnowledgeStore) {
    store.onRestore(() => {
      clearAllCache();
    });
  }

  function prefCacheKey(
    actor: Wb30ActorContext,
    botId: string,
    space: Wb30Space,
    knowledgeRevision: string,
  ): string {
    const actorPartition = space.kind === 'personal' ? actor.actorId : '*';
    return `${actor.tenantId}\u0000${actorPartition}\u0000${botId}\u0000${wb30SpaceKey(space)}\u0000${knowledgeRevision}`;
  }

  async function resolveBotForRead(
    actor: Wb30ActorContext,
    botId: string,
    requestedSpace: Wb30Space | null,
    tx?: Wb30TransactionContext,
  ): Promise<
    Wb30Result<
      Readonly<{
        bot: KnowledgeBotRecord;
        visibleSpaces: readonly Wb30Space[];
      }>
    >
  > {
    let bot = await store.getBot(actor.tenantId, botId, tx);

    if (botPolicyPort && requestedSpace !== null) {
      const policyRes = await botPolicyPort.getBotPolicy(actor, {
        botId,
        space: requestedSpace,
      });
      if (!policyRes.ok) return policyRes;
      if (!bot) {
        const rev = policyRes.data.knowledgeRevision;
        bot = Object.freeze({
          tenantId: actor.tenantId,
          botId,
          ownerActorId: actor.actorId,
          allowedSpaces: Object.freeze([Object.freeze(structuredClone(requestedSpace))]),
          configActorIds: null,
          knowledgeVersion: parseVersionNumber(rev),
          knowledgeRevision: rev,
          policyEpoch: policyRes.data.policyEpoch,
          updatedAt: clock.nowIso(),
        });
      }
    }

    if (!bot || bot.tenantId !== actor.tenantId) {
      return wb30Err('NOT_FOUND', `Bot "${botId}" was not found.`);
    }

    const visibleSpaces: Wb30Space[] = [];
    for (const candidate of bot.allowedSpaces) {
      if (candidate.kind === 'personal' && bot.ownerActorId !== actor.actorId) {
        continue;
      }
      const spaceAuth = await authorize(actor, candidate);
      if (spaceAuth.ok) {
        visibleSpaces.push(candidate);
      }
    }

    if (requestedSpace !== null) {
      const matchesSpace = visibleSpaces.some((s) =>
        sameWb30Space(s, requestedSpace),
      );
      if (!matchesSpace) {
        return wb30Err(
          'NOT_FOUND',
          `Bot "${botId}" is not visible in the requested space.`,
        );
      }
      return wb30Ok(
        Object.freeze({
          bot,
          visibleSpaces: Object.freeze([requestedSpace]),
        }),
        200,
      );
    }

    if (visibleSpaces.length === 0) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${botId}" is not visible to actor "${actor.actorId}".`,
      );
    }

    return wb30Ok(
      Object.freeze({
        bot,
        visibleSpaces: Object.freeze(visibleSpaces),
      }),
      200,
    );
  }

  async function resolveAndAuthorizeBotForWrite(
    actor: Wb30ActorContext,
    botId: string,
    space: Wb30Space,
    tx: Wb30TransactionContext,
  ): Promise<Wb30Result<KnowledgeBotRecord>> {
    if (!isWriterRole(actor.role)) {
      return wb30Err(
        'READ_ONLY_ROLE',
        `Role "${actor.role}" is not permitted to modify bot knowledge.`,
        { retryable: false },
      );
    }

    let bot = await store.getBot(actor.tenantId, botId, tx);

    if (botPolicyPort) {
      const policyRes = await botPolicyPort.getBotPolicy(actor, { botId, space });
      if (!policyRes.ok) return policyRes;
      if (!policyRes.data.capabilities.canEdit) {
        return wb30Err(
          'FORBIDDEN',
          `Actor "${actor.actorId}" is not permitted to configure bot "${botId}".`,
          {
            retryable: false,
            details: {
              unavailableReason: policyRes.data.capabilities.unavailableReason,
            },
          },
        );
      }
      if (!bot) {
        const rev = policyRes.data.knowledgeRevision;
        bot = await store.saveBot(
          {
            tenantId: actor.tenantId,
            botId,
            ownerActorId: actor.actorId,
            allowedSpaces: Object.freeze([Object.freeze(structuredClone(space))]),
            configActorIds: null,
            knowledgeVersion: parseVersionNumber(rev),
            knowledgeRevision: rev,
            policyEpoch: policyRes.data.policyEpoch,
            updatedAt: clock.nowIso(),
          },
          tx,
        );
      }
    }

    if (!bot || bot.tenantId !== actor.tenantId) {
      return wb30Err('NOT_FOUND', `Bot "${botId}" was not found.`);
    }

    const inSpace = bot.allowedSpaces.some((s) => sameWb30Space(s, space));
    if (!inSpace) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${botId}" is not assigned to the requested space.`,
      );
    }
    if (space.kind === 'personal' && bot.ownerActorId !== actor.actorId) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${botId}" is private to its personal owner.`,
      );
    }

    if (
      bot.configActorIds !== null &&
      !bot.configActorIds.includes(actor.actorId)
    ) {
      return wb30Err(
        'FORBIDDEN',
        `Actor "${actor.actorId}" lacks configuration permission for bot "${botId}".`,
        { retryable: false },
      );
    }

    if (canConfigureBot) {
      const cfgRes = await canConfigureBot(actor, { botId, space });
      if (!cfgRes.ok) return cfgRes;
    }

    return wb30Ok(bot, 200);
  }

  function isPreferenceVisibleToActor(
    pref: StoredBotPreferenceRecord,
    actor: Wb30ActorContext,
    visibleSpaces: readonly Wb30Space[],
  ): boolean {
    if (pref.tenantId !== actor.tenantId) return false;
    if (!visibleSpaces.some((s) => sameWb30Space(s, pref.scope))) return false;
    if (pref.scope.kind === 'personal' && pref.ownerActorId !== actor.actorId) {
      return false;
    }
    return true;
  }

  function validateExpectedRevisions(
    parsedCmd: Wb30Cmd,
    expectedKnowledgeRevision: string,
    bot: KnowledgeBotRecord,
    actor: Wb30ActorContext,
  ): Wb30Result<void> {
    if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
      return wb30Err(
        'REVISION_CONFLICT',
        'Policy epoch is stale; refresh before updating bot knowledge.',
        { retryable: false },
      );
    }
    if (
      parsedCmd.expectedRevision !== null &&
      parsedCmd.expectedRevision !== expectedKnowledgeRevision
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        'expectedRevision and expectedKnowledgeRevision must match when both are provided.',
        { retryable: false },
      );
    }
    if (expectedKnowledgeRevision !== bot.knowledgeRevision) {
      return wb30Err(
        'REVISION_CONFLICT',
        `Expected knowledgeRevision "${expectedKnowledgeRevision}" does not match current "${bot.knowledgeRevision}".`,
        {
          currentRevision: bot.knowledgeRevision,
          retryable: false,
        },
      );
    }
    return wb30Ok(undefined);
  }

  // -------------------------------------------------------------------------
  // 1. GET /bots/:id/knowledge (Pure Read, Live Library ACL Filtering)
  // -------------------------------------------------------------------------

  async function getBotKnowledge(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<GetBotKnowledgeProjectionResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const guard = assertSafeKnowledgeInput(input, 'getBotKnowledge');
    if (!guard.ok) return guard;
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

    const botRes = await resolveBotForRead(actor, input.botId, requestedSpace);
    if (!botRes.ok) return botRes;
    const { bot, visibleSpaces } = botRes.data;

    // Re-verify live read ACL on every linked library — linking NEVER expands original ACL!
    const rawLinks = await store.listLinksForBot(
      actor.tenantId,
      bot.botId,
      requestedSpace,
    );
    const libraries: Wb30BotLibraryRef[] = [];
    for (const link of rawLinks) {
      if (!visibleSpaces.some((s) => sameWb30Space(s, link.space))) {
        continue;
      }
      const aclCheck = await libraryAclPort.checkLibraryRead(actor, {
        libraryId: link.libraryId,
        scope: link.space,
      });
      if (!aclCheck.ok) {
        continue;
      }
      libraries.push(
        Object.freeze({
          libraryId: aclCheck.data.libraryId,
          revision: aclCheck.data.revision,
          scope: aclCheck.data.scope,
          label: aclCheck.data.label,
        }),
      );
    }

    const rawPrefs = await store.listPreferencesForBot(
      actor.tenantId,
      bot.botId,
      requestedSpace,
    );
    const visiblePrefs = rawPrefs.filter((pref) =>
      isPreferenceVisibleToActor(pref, actor, visibleSpaces),
    );
    const preferences: readonly Wb30BotPreferenceRecord[] = Object.freeze(
      visiblePrefs.map(toPreferenceDto),
    );

    // Strictly ONLY `confirmed` preferences matching `(botId, visibleSpaces)` are effective!
    const effectivePreferenceIds: readonly string[] = Object.freeze(
      visiblePrefs
        .filter((pref) => pref.state === 'confirmed')
        .map((pref) => pref.preferenceId),
    );
    const effectiveLibraryIds: readonly string[] = Object.freeze(
      libraries.map((lib) => lib.libraryId),
    );

    return wb30Ok(
      Object.freeze({
        botId: bot.botId,
        knowledgeRevision: bot.knowledgeRevision,
        libraries: Object.freeze(libraries),
        preferences,
        effectivePreferenceIds,
        effectiveLibraryIds,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // 2. PATCH /bots/:id/knowledge (Link Libraries Without Expanding Original ACL)
  // -------------------------------------------------------------------------

  async function patchBotKnowledge(
    actor: Wb30ActorContext,
    cmd: PatchBotKnowledgeCmd,
  ): Promise<Wb30Result<PatchBotKnowledgeResult>> {
    const guard = assertSafeKnowledgeInput(cmd, 'patchBotKnowledge');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }
    const keysCheck = validateAllowedOwnKeys(
      cmd,
      PATCH_KNOWLEDGE_CMD_KEYS,
      'patchBotKnowledge',
    );
    if (!keysCheck.ok) return keysCheck;

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const botId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }

    const expectedKnowledgeRevision = readOwn(cmd, 'expectedKnowledgeRevision');
    if (!isValidWb30Identifier(expectedKnowledgeRevision)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'expectedKnowledgeRevision must be a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }

    const libraryRefsRes = parseLibraryRefsArray(readOwn(cmd, 'libraryRefs'));
    if (!libraryRefsRes.ok) return libraryRefsRes;
    const libraryRefs = libraryRefsRes.data;

    const canonicalPayload = {
      botId,
      expectedKnowledgeRevision,
      libraryRefs,
    };

    return executeIdempotentCommand({
      actor,
      action: 'wb30.knowledge.links.patch',
      cmd: baseCmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        botId,
        expectedKnowledgeRevision,
        libraryIds: libraryRefs.map((r) => r.libraryId),
      },
      execute: async (tx, parsedCmd) => {
        const botRes = await resolveAndAuthorizeBotForWrite(
          actor,
          botId,
          parsedCmd.space,
          tx,
        );
        if (!botRes.ok) {
          return { ok: false, error: botRes.error, resourceId: botId };
        }
        const bot = botRes.data;

        const revCheck = validateExpectedRevisions(
          parsedCmd,
          expectedKnowledgeRevision,
          bot,
          actor,
        );
        if (!revCheck.ok) {
          return {
            ok: false,
            error: revCheck.error,
            resourceId: bot.botId,
            revision: bot.knowledgeRevision,
          };
        }

        // Verify EVERY referenced library matches command space AND passes live actor read ACL!
        // Linking NEVER expands or modifies original library ACLs.
        const verifiedLinks: BotKnowledgeLinkRecord[] = [];
        const now = clock.nowIso();
        const nextRev = nextKnowledgeRevision(bot.knowledgeVersion);

        for (const libRef of libraryRefs) {
          if (!sameWb30Space(libRef.scope, parsedCmd.space)) {
            return {
              ok: false,
              error: {
                code: 'FORBIDDEN',
                httpStatus: 403,
                message: `Library "${libRef.libraryId}" scope does not match command space.`,
                retryable: false,
              },
              resourceId: bot.botId,
              revision: bot.knowledgeRevision,
            };
          }

          const aclCheck = await libraryAclPort.checkLibraryRead(actor, {
            libraryId: libRef.libraryId,
            scope: libRef.scope,
            expectedRevision: libRef.revision,
          });
          if (!aclCheck.ok) {
            return {
              ok: false,
              error: aclCheck.error,
              resourceId: bot.botId,
              revision: bot.knowledgeRevision,
            };
          }

          verifiedLinks.push(
            Object.freeze({
              tenantId: actor.tenantId,
              botId: bot.botId,
              space: Object.freeze(structuredClone(parsedCmd.space)),
              libraryId: aclCheck.data.libraryId,
              revision: aclCheck.data.revision,
              label: aclCheck.data.label,
              linkedByActorId: actor.actorId,
              knowledgeRevision: nextRev.revision,
              operationId: parsedCmd.operationId,
              linkedAt: now,
              updatedAt: now,
            }),
          );
        }

        await store.replaceLinksForBotSpace(
          actor.tenantId,
          bot.botId,
          parsedCmd.space,
          verifiedLinks,
          tx,
        );

        await store.saveBot(
          {
            ...bot,
            knowledgeVersion: nextRev.version,
            knowledgeRevision: nextRev.revision,
            updatedAt: now,
          },
          tx,
        );

        invalidateBotCache(actor.tenantId, bot.botId);

        return {
          ok: true,
          resourceId: bot.botId,
          revision: nextRev.revision,
          httpStatus: 200,
          auditMetadata: {
            botId: bot.botId,
            knowledgeRevision: nextRev.revision,
            linkedLibraryIds: verifiedLinks.map((l) => l.libraryId),
            linkedCount: verifiedLinks.length,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              botId: bot.botId,
              knowledgeRevision: nextRev.revision,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.knowledge.links.updated',
              payload: {
                botId: bot.botId,
                knowledgeRevision: nextRev.revision,
                linkedLibraryIds: verifiedLinks.map((l) => l.libraryId),
              },
            },
          ],
        };
      },
    });
  }

  // -------------------------------------------------------------------------
  // 3. POST /bots/:id/preferences (Create Pending Candidate — Never Auto-Effective)
  // -------------------------------------------------------------------------

  async function createPreference(
    actor: Wb30ActorContext,
    cmd: CreateBotPreferenceCmd,
  ): Promise<Wb30Result<CreateBotPreferenceResult>> {
    const guard = assertSafeKnowledgeInput(cmd, 'createPreference');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }
    const keysCheck = validateAllowedOwnKeys(
      cmd,
      CREATE_PREFERENCE_CMD_KEYS,
      'createPreference',
    );
    if (!keysCheck.ok) return keysCheck;

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const botId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }

    const expectedKnowledgeRevision = readOwn(cmd, 'expectedKnowledgeRevision');
    if (!isValidWb30Identifier(expectedKnowledgeRevision)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'expectedKnowledgeRevision must be a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }

    const sourceRefRes = parseRef(readOwn(cmd, 'sourceRef'));
    if (!sourceRefRes.ok) return sourceRefRes;
    const sourceRef = sourceRefRes.data;

    const sourceVersion = readOwn(cmd, 'sourceVersion');
    if (!isValidWb30Identifier(sourceVersion)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'sourceVersion must be a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }

    const rawExcerpt = readOwn(cmd, 'excerpt');
    if (
      typeof rawExcerpt !== 'string' ||
      rawExcerpt.trim().length === 0 ||
      rawExcerpt.trim().length > MAX_EXCERPT_LENGTH
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        `excerpt must be a non-empty string (<= ${MAX_EXCERPT_LENGTH} chars).`,
        { operationId: baseCmd.operationId },
      );
    }
    const excerpt = rawExcerpt.trim();

    const canonicalPayload = {
      botId,
      expectedKnowledgeRevision,
      sourceRef,
      sourceVersion,
      excerpt,
    };

    return executeIdempotentCommand({
      actor,
      action: 'wb30.knowledge.preference.create',
      cmd: baseCmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        botId,
        expectedKnowledgeRevision,
        sourceBotId: sourceRef.botId,
        sourceConversationId: sourceRef.conversationId,
        sourceMessageId: sourceRef.messageId,
        sourceRevision: sourceRef.revision,
        sourceVersion,
      },
      execute: async (tx, parsedCmd) => {
        // 1. Verify actor has configuration permission on (botId, space).
        const botRes = await resolveAndAuthorizeBotForWrite(
          actor,
          botId,
          parsedCmd.space,
          tx,
        );
        if (!botRes.ok) {
          return { ok: false, error: botRes.error, resourceId: botId };
        }
        const bot = botRes.data;

        // 2. Enforce strict bot & space provenance binding on sourceRef.
        if (sourceRef.botId !== bot.botId) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: `Cited source belongs to bot "${sourceRef.botId}" and cannot create a preference for bot "${bot.botId}".`,
              retryable: false,
            },
            resourceId: bot.botId,
            revision: bot.knowledgeRevision,
          };
        }

        if (!sameWb30Space(sourceRef.space, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: 'Cited source space must match command space.',
              retryable: false,
            },
            resourceId: bot.botId,
            revision: bot.knowledgeRevision,
          };
        }

        // 3. Re-verify source space authorization and authoritative source readability.
        const sourceSpaceAuth = await authorize(actor, sourceRef.space);
        if (!sourceSpaceAuth.ok) {
          return {
            ok: false,
            error: sourceSpaceAuth.error,
            resourceId: bot.botId,
            revision: bot.knowledgeRevision,
          };
        }

        const sourceReadCheck = await sourceReadPort.verifySourceReadable(actor, {
          sourceRef,
          sourceVersion,
        });
        if (!sourceReadCheck.ok) {
          return {
            ok: false,
            error: sourceReadCheck.error,
            resourceId: bot.botId,
            revision: bot.knowledgeRevision,
          };
        }

        // 4. Optimistic lock on knowledgeRevision.
        const revCheck = validateExpectedRevisions(
          parsedCmd,
          expectedKnowledgeRevision,
          bot,
          actor,
        );
        if (!revCheck.ok) {
          return {
            ok: false,
            error: revCheck.error,
            resourceId: bot.botId,
            revision: bot.knowledgeRevision,
          };
        }

        // 5. Persist strictly as `pending` candidate (NEVER auto-confirmed!).
        const now = clock.nowIso();
        const nextRev = nextKnowledgeRevision(bot.knowledgeVersion);
        const preferenceId = `pref_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${bot.botId}:${parsedCmd.operationId}:${sourceRef.conversationId}:${sourceRef.messageId}`,
        ).slice(0, 24)}`;
        const preferenceRevision = 'prefrev-1';

        const storedPref: StoredBotPreferenceRecord = Object.freeze({
          tenantId: actor.tenantId,
          preferenceId,
          botId: bot.botId,
          ownerActorId: actor.actorId,
          state: 'pending' as Wb30PreferenceState,
          scope: Object.freeze(structuredClone(parsedCmd.space)),
          sourceRef: Object.freeze(structuredClone(sourceRef)),
          sourceVersion: sourceReadCheck.data.sourceVersion,
          sourceTitle: sourceReadCheck.data.title,
          excerpt,
          preferenceVersion: 1,
          revision: preferenceRevision,
          knowledgeRevision: nextRev.revision,
          createdByActorId: actor.actorId,
          confirmedByActorId: null,
          confirmedAt: null,
          revokedByActorId: null,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        });

        await store.savePreference(storedPref, tx);
        await store.saveBot(
          {
            ...bot,
            knowledgeVersion: nextRev.version,
            knowledgeRevision: nextRev.revision,
            updatedAt: now,
          },
          tx,
        );

        await store.appendPreferenceAudit(
          {
            auditId: makePreferenceAuditId({
              tenantId: actor.tenantId,
              botId: bot.botId,
              preferenceId,
              action: 'created',
              operationId: parsedCmd.operationId,
              preferenceRevision,
              createdAt: now,
            }),
            tenantId: actor.tenantId,
            botId: bot.botId,
            preferenceId,
            action: 'created',
            fromState: null,
            toState: 'pending',
            scope: storedPref.scope,
            sourceRef: storedPref.sourceRef,
            sourceVersion: storedPref.sourceVersion,
            preferenceRevision,
            knowledgeRevision: nextRev.revision,
            actorId: actor.actorId,
            operationId: parsedCmd.operationId,
            createdAt: now,
          },
          tx,
        );

        invalidateBotCache(actor.tenantId, bot.botId);

        const dto = toPreferenceDto(storedPref);
        return {
          ok: true,
          resourceId: preferenceId,
          revision: nextRev.revision,
          httpStatus: 201,
          auditMetadata: {
            botId: bot.botId,
            preferenceId,
            state: 'pending',
            preferenceRevision,
            knowledgeRevision: nextRev.revision,
            sourceConversationId: sourceRef.conversationId,
            sourceMessageId: sourceRef.messageId,
            sourceVersion: storedPref.sourceVersion,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              botId: bot.botId,
              knowledgeRevision: nextRev.revision,
              preference: dto,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.knowledge.preference.created',
              payload: {
                botId: bot.botId,
                preferenceId,
                state: 'pending',
                preferenceRevision,
                knowledgeRevision: nextRev.revision,
                sourceMessageId: sourceRef.messageId,
                sourceVersion: storedPref.sourceVersion,
              },
            },
          ],
        };
      },
    });
  }

  // -------------------------------------------------------------------------
  // 4. POST /bots/:id/preferences/:pid/confirm (Explicit Scoped Confirmation)
  // -------------------------------------------------------------------------

  async function confirmPreference(
    actor: Wb30ActorContext,
    cmd: ConfirmBotPreferenceCmd,
  ): Promise<Wb30Result<UpdateBotPreferenceStateResult>> {
    const guard = assertSafeKnowledgeInput(cmd, 'confirmPreference');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }
    const keysCheck = validateAllowedOwnKeys(
      cmd,
      CONFIRM_OR_REVOKE_CMD_KEYS,
      'confirmPreference',
    );
    if (!keysCheck.ok) return keysCheck;

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const botId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }

    const preferenceId = readOwn(cmd, 'preferenceId');
    if (!isValidWb30Identifier(preferenceId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'preferenceId must be a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }

    const expectedKnowledgeRevision = readOwn(cmd, 'expectedKnowledgeRevision');
    if (!isValidWb30Identifier(expectedKnowledgeRevision)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'expectedKnowledgeRevision must be a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }

    const scopeRes = parseSpace(readOwn(cmd, 'scope'));
    if (!scopeRes.ok) return scopeRes;
    const scope = scopeRes.data;

    const canonicalPayload = {
      botId,
      preferenceId,
      expectedKnowledgeRevision,
      scope,
    };

    return executeIdempotentCommand({
      actor,
      action: 'wb30.knowledge.preference.confirm',
      cmd: baseCmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        botId,
        preferenceId,
        expectedKnowledgeRevision,
        targetScope: scope,
      },
      execute: async (tx, parsedCmd) => {
        if (!sameWb30Space(scope, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: 'Confirmed preference scope must match command space.',
              retryable: false,
            },
            resourceId: preferenceId,
          };
        }

        const scopeAuth = await authorize(actor, scope);
        if (!scopeAuth.ok) {
          return { ok: false, error: scopeAuth.error, resourceId: preferenceId };
        }

        const botRes = await resolveAndAuthorizeBotForWrite(
          actor,
          botId,
          scope,
          tx,
        );
        if (!botRes.ok) {
          return { ok: false, error: botRes.error, resourceId: botId };
        }
        const bot = botRes.data;

        const existing = await store.getPreference(actor.tenantId, preferenceId, tx);
        if (
          !existing ||
          existing.botId !== bot.botId ||
          (existing.scope.kind === 'personal' &&
            existing.ownerActorId !== actor.actorId)
        ) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Preference "${preferenceId}" was not found for bot "${bot.botId}".`,
              retryable: false,
            },
            resourceId: preferenceId,
          };
        }

        // Strict scope boundary: never allow confirming a preference into a different space/project!
        if (!sameWb30Space(scope, existing.sourceRef.space)) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message:
                'Cannot confirm preference outside its cited source space (cross-space isolation enforced).',
              retryable: false,
            },
            resourceId: preferenceId,
            revision: existing.revision,
          };
        }

        if (existing.state === 'revoked') {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_UNSUPPORTED',
              httpStatus: 422,
              message: `Preference "${preferenceId}" has been revoked and cannot be re-confirmed.`,
              retryable: false,
            },
            resourceId: preferenceId,
            revision: existing.revision,
          };
        }

        if (existing.state === 'confirmed') {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Preference "${preferenceId}" is already confirmed.`,
              retryable: false,
              currentRevision: bot.knowledgeRevision,
            },
            resourceId: preferenceId,
            revision: bot.knowledgeRevision,
          };
        }

        const revCheck = validateExpectedRevisions(
          parsedCmd,
          expectedKnowledgeRevision,
          bot,
          actor,
        );
        if (!revCheck.ok) {
          return {
            ok: false,
            error: revCheck.error,
            resourceId: preferenceId,
            revision: bot.knowledgeRevision,
          };
        }

        // Defense in depth: re-verify cited source is still readable before activating preference.
        const sourceCheck = await sourceReadPort.verifySourceReadable(actor, {
          sourceRef: existing.sourceRef,
          sourceVersion: existing.sourceVersion,
        });
        if (!sourceCheck.ok) {
          return {
            ok: false,
            error: sourceCheck.error,
            resourceId: preferenceId,
            revision: bot.knowledgeRevision,
          };
        }

        const now = clock.nowIso();
        const nextRev = nextKnowledgeRevision(bot.knowledgeVersion);
        const nextPrefVersion = existing.preferenceVersion + 1;
        const nextPrefRevision = `prefrev-${nextPrefVersion}`;

        const updatedPref: StoredBotPreferenceRecord = Object.freeze({
          ...existing,
          state: 'confirmed',
          scope: Object.freeze(structuredClone(scope)),
          preferenceVersion: nextPrefVersion,
          revision: nextPrefRevision,
          knowledgeRevision: nextRev.revision,
          confirmedByActorId: actor.actorId,
          confirmedAt: now,
          updatedAt: now,
        });

        await store.savePreference(updatedPref, tx);
        await store.saveBot(
          {
            ...bot,
            knowledgeVersion: nextRev.version,
            knowledgeRevision: nextRev.revision,
            updatedAt: now,
          },
          tx,
        );

        await store.appendPreferenceAudit(
          {
            auditId: makePreferenceAuditId({
              tenantId: actor.tenantId,
              botId: bot.botId,
              preferenceId,
              action: 'confirmed',
              operationId: parsedCmd.operationId,
              preferenceRevision: nextPrefRevision,
              createdAt: now,
            }),
            tenantId: actor.tenantId,
            botId: bot.botId,
            preferenceId,
            action: 'confirmed',
            fromState: 'pending',
            toState: 'confirmed',
            scope: updatedPref.scope,
            sourceRef: updatedPref.sourceRef,
            sourceVersion: updatedPref.sourceVersion,
            preferenceRevision: nextPrefRevision,
            knowledgeRevision: nextRev.revision,
            actorId: actor.actorId,
            operationId: parsedCmd.operationId,
            createdAt: now,
          },
          tx,
        );

        invalidateBotCache(actor.tenantId, bot.botId);

        const dto = toPreferenceDto(updatedPref);
        return {
          ok: true,
          resourceId: preferenceId,
          revision: nextRev.revision,
          httpStatus: 200,
          auditMetadata: {
            botId: bot.botId,
            preferenceId,
            fromState: 'pending',
            toState: 'confirmed',
            preferenceRevision: nextPrefRevision,
            knowledgeRevision: nextRev.revision,
            sourceMessageId: updatedPref.sourceRef.messageId,
            sourceVersion: updatedPref.sourceVersion,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              botId: bot.botId,
              knowledgeRevision: nextRev.revision,
              preference: dto,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.knowledge.preference.confirmed',
              payload: {
                botId: bot.botId,
                preferenceId,
                state: 'confirmed',
                preferenceRevision: nextPrefRevision,
                knowledgeRevision: nextRev.revision,
                sourceMessageId: updatedPref.sourceRef.messageId,
                sourceVersion: updatedPref.sourceVersion,
              },
            },
          ],
        };
      },
    });
  }

  // -------------------------------------------------------------------------
  // 5. POST /bots/:id/preferences/:pid/revoke (Immediate Deactivation + Audit Preservation)
  // -------------------------------------------------------------------------

  async function revokePreference(
    actor: Wb30ActorContext,
    cmd: RevokeBotPreferenceCmd,
  ): Promise<Wb30Result<UpdateBotPreferenceStateResult>> {
    const guard = assertSafeKnowledgeInput(cmd, 'revokePreference');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }
    const keysCheck = validateAllowedOwnKeys(
      cmd,
      CONFIRM_OR_REVOKE_CMD_KEYS,
      'revokePreference',
    );
    if (!keysCheck.ok) return keysCheck;

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const botId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }

    const preferenceId = readOwn(cmd, 'preferenceId');
    if (!isValidWb30Identifier(preferenceId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'preferenceId must be a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }

    const expectedKnowledgeRevision = readOwn(cmd, 'expectedKnowledgeRevision');
    if (!isValidWb30Identifier(expectedKnowledgeRevision)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'expectedKnowledgeRevision must be a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }

    const scopeRes = parseSpace(readOwn(cmd, 'scope'));
    if (!scopeRes.ok) return scopeRes;
    const scope = scopeRes.data;

    const canonicalPayload = {
      botId,
      preferenceId,
      expectedKnowledgeRevision,
      scope,
    };

    return executeIdempotentCommand({
      actor,
      action: 'wb30.knowledge.preference.revoke',
      cmd: baseCmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        botId,
        preferenceId,
        expectedKnowledgeRevision,
        targetScope: scope,
      },
      execute: async (tx, parsedCmd) => {
        if (!sameWb30Space(scope, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: 'Revoke scope must match command space.',
              retryable: false,
            },
            resourceId: preferenceId,
          };
        }

        const scopeAuth = await authorize(actor, scope);
        if (!scopeAuth.ok) {
          return { ok: false, error: scopeAuth.error, resourceId: preferenceId };
        }

        const botRes = await resolveAndAuthorizeBotForWrite(
          actor,
          botId,
          scope,
          tx,
        );
        if (!botRes.ok) {
          return { ok: false, error: botRes.error, resourceId: botId };
        }
        const bot = botRes.data;

        const existing = await store.getPreference(actor.tenantId, preferenceId, tx);
        if (
          !existing ||
          existing.botId !== bot.botId ||
          (existing.scope.kind === 'personal' &&
            existing.ownerActorId !== actor.actorId)
        ) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Preference "${preferenceId}" was not found for bot "${bot.botId}".`,
              retryable: false,
            },
            resourceId: preferenceId,
          };
        }

        if (!sameWb30Space(scope, existing.scope)) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: 'Revoke scope does not match the preference scope.',
              retryable: false,
            },
            resourceId: preferenceId,
            revision: existing.revision,
          };
        }

        if (existing.state === 'revoked') {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Preference "${preferenceId}" is already revoked.`,
              retryable: false,
              currentRevision: bot.knowledgeRevision,
            },
            resourceId: preferenceId,
            revision: bot.knowledgeRevision,
          };
        }

        const revCheck = validateExpectedRevisions(
          parsedCmd,
          expectedKnowledgeRevision,
          bot,
          actor,
        );
        if (!revCheck.ok) {
          return {
            ok: false,
            error: revCheck.error,
            resourceId: preferenceId,
            revision: bot.knowledgeRevision,
          };
        }

        // Revocation always succeeds regardless of whether the original source is still readable,
        // and permanently preserves `sourceRef` + `sourceVersion` in record & audit.
        const now = clock.nowIso();
        const previousState = existing.state;
        const nextRev = nextKnowledgeRevision(bot.knowledgeVersion);
        const nextPrefVersion = existing.preferenceVersion + 1;
        const nextPrefRevision = `prefrev-${nextPrefVersion}`;

        const revokedPref: StoredBotPreferenceRecord = Object.freeze({
          ...existing,
          state: 'revoked',
          preferenceVersion: nextPrefVersion,
          revision: nextPrefRevision,
          knowledgeRevision: nextRev.revision,
          revokedByActorId: actor.actorId,
          revokedAt: now,
          updatedAt: now,
        });

        await store.savePreference(revokedPref, tx);
        await store.saveBot(
          {
            ...bot,
            knowledgeVersion: nextRev.version,
            knowledgeRevision: nextRev.revision,
            updatedAt: now,
          },
          tx,
        );

        await store.appendPreferenceAudit(
          {
            auditId: makePreferenceAuditId({
              tenantId: actor.tenantId,
              botId: bot.botId,
              preferenceId,
              action: 'revoked',
              operationId: parsedCmd.operationId,
              preferenceRevision: nextPrefRevision,
              createdAt: now,
            }),
            tenantId: actor.tenantId,
            botId: bot.botId,
            preferenceId,
            action: 'revoked',
            fromState: previousState,
            toState: 'revoked',
            scope: revokedPref.scope,
            sourceRef: revokedPref.sourceRef,
            sourceVersion: revokedPref.sourceVersion,
            preferenceRevision: nextPrefRevision,
            knowledgeRevision: nextRev.revision,
            actorId: actor.actorId,
            operationId: parsedCmd.operationId,
            createdAt: now,
          },
          tx,
        );

        // Immediately invalidate retrieval cache so subsequent queries & KnowledgeRefPort return empty.
        invalidateBotCache(actor.tenantId, bot.botId);

        const dto = toPreferenceDto(revokedPref);
        return {
          ok: true,
          resourceId: preferenceId,
          revision: nextRev.revision,
          httpStatus: 200,
          auditMetadata: {
            botId: bot.botId,
            preferenceId,
            fromState: previousState,
            toState: 'revoked',
            preferenceRevision: nextPrefRevision,
            knowledgeRevision: nextRev.revision,
            sourceConversationId: revokedPref.sourceRef.conversationId,
            sourceMessageId: revokedPref.sourceRef.messageId,
            sourceVersion: revokedPref.sourceVersion,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              botId: bot.botId,
              knowledgeRevision: nextRev.revision,
              preference: dto,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.knowledge.preference.revoked',
              payload: {
                botId: bot.botId,
                preferenceId,
                state: 'revoked',
                preferenceRevision: nextPrefRevision,
                knowledgeRevision: nextRev.revision,
                sourceMessageId: revokedPref.sourceRef.messageId,
                sourceVersion: revokedPref.sourceVersion,
              },
            },
          ],
        };
      },
    });
  }

  // -------------------------------------------------------------------------
  // 6. GET /bots/:id/knowledge/audit (Read Immutable Preference Provenance Audit)
  // -------------------------------------------------------------------------

  async function listPreferenceAudit(
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      preferenceId?: string;
      space?: Wb30Space | null;
    }>,
  ): Promise<Wb30Result<GetBotPreferenceAuditResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const guard = assertSafeKnowledgeInput(input, 'listPreferenceAudit');
    if (!guard.ok) return guard;
    if (!isValidWb30Identifier(input.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }
    if (
      input.preferenceId !== undefined &&
      !isValidWb30Identifier(input.preferenceId)
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        'preferenceId must be a valid identifier.',
      );
    }

    let requestedSpace: Wb30Space | null = null;
    if (input.space !== undefined && input.space !== null) {
      const spaceRes = parseSpace(input.space);
      if (!spaceRes.ok) return spaceRes;
      requestedSpace = spaceRes.data;
      const spaceAuth = await authorize(actor, requestedSpace);
      if (!spaceAuth.ok) return spaceAuth;
    }

    const botRes = await resolveBotForRead(actor, input.botId, requestedSpace);
    if (!botRes.ok) return botRes;
    const { bot, visibleSpaces } = botRes.data;

    const allAudits = await store.listPreferenceAudit(actor.tenantId, {
      botId: bot.botId,
      ...(input.preferenceId !== undefined
        ? { preferenceId: input.preferenceId }
        : {}),
    });

    const visibleEntries: BotPreferenceAuditRecord[] = [];
    for (const entry of allAudits) {
      if (!visibleSpaces.some((s) => sameWb30Space(s, entry.scope))) continue;
      if (entry.scope.kind === 'personal') {
        const pref = await store.getPreference(actor.tenantId, entry.preferenceId);
        if (!pref || pref.ownerActorId !== actor.actorId) continue;
      }
      visibleEntries.push(entry);
    }

    return wb30Ok(
      Object.freeze({
        botId: bot.botId,
        knowledgeRevision: bot.knowledgeRevision,
        entries: Object.freeze(visibleEntries),
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // 7. Full `KnowledgeRefPort` Implementation (B4 -> A3 Next-Turn Context)
  // -------------------------------------------------------------------------

  async function listConfirmedKnowledge(
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      space: Wb30Space;
      requestedRefs?: readonly Wb30KnowledgeContextRef[];
    }>,
  ): Promise<Wb30Result<readonly ConfirmedKnowledgeItem[]>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const guard = assertSafeKnowledgeInput(input, 'listConfirmedKnowledge');
    if (!guard.ok) return guard;
    if (!isPlainRecord(input)) {
      return wb30Err('VALIDATION_ERROR', 'input must be a plain object.');
    }
    if (!isValidWb30Identifier(input.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }

    const spaceRes = parseSpace(input.space);
    if (!spaceRes.ok) return spaceRes;
    const space = spaceRes.data;

    const requestedRefsRes = parseKnowledgeContextRefs(input.requestedRefs);
    if (!requestedRefsRes.ok) return requestedRefsRes;
    const requestedRefs = requestedRefsRes.data;

    const spaceAuth = await authorize(actor, space);
    if (!spaceAuth.ok) return spaceAuth;

    const botRes = await resolveBotForRead(actor, input.botId, space);
    if (!botRes.ok) return botRes;
    const { bot, visibleSpaces } = botRes.data;

    // 1. Live ACL-checked linked libraries for strictly `(botId, space)`.
    //    NEVER cached across reads so external library ACL revocations take effect immediately.
    const rawLinks = await store.listLinksForBot(actor.tenantId, bot.botId, space);
    const confirmedLibraries: ConfirmedKnowledgeItem[] = [];
    for (const link of rawLinks) {
      if (!sameWb30Space(link.space, space)) continue;
      const aclCheck = await libraryAclPort.checkLibraryRead(actor, {
        libraryId: link.libraryId,
        scope: space,
      });
      if (!aclCheck.ok) {
        continue;
      }
      confirmedLibraries.push(
        Object.freeze({
          knowledgeId: aclCheck.data.libraryId,
          kind: 'library',
          revision: aclCheck.data.revision,
          scope: aclCheck.data.scope,
          label: aclCheck.data.label,
          excerpt: aclCheck.data.excerpt,
          sourceRef: null,
        }),
      );
    }

    // 2. Confirmed preferences strictly matching `(tenantId, botId, space)` (+ ownerActorId for personal).
    const key = prefCacheKey(actor, bot.botId, space, bot.knowledgeRevision);
    let confirmedPrefs = confirmedPrefCache.get(key);
    if (confirmedPrefs !== undefined) {
      cacheHits += 1;
    } else {
      cacheMisses += 1;
      const rawPrefs = await store.listPreferencesForBot(
        actor.tenantId,
        bot.botId,
        space,
      );
      const eligible = rawPrefs
        .filter(
          (pref) =>
            pref.state === 'confirmed' &&
            pref.botId === bot.botId &&
            sameWb30Space(pref.scope, space) &&
            isPreferenceVisibleToActor(pref, actor, visibleSpaces),
        )
        .map(toConfirmedPreferenceItem);
      confirmedPrefs = Object.freeze(eligible);
      confirmedPrefCache.set(key, confirmedPrefs);
    }

    const combined: readonly ConfirmedKnowledgeItem[] = Object.freeze([
      ...confirmedLibraries,
      ...confirmedPrefs,
    ]);

    if (requestedRefs === undefined) {
      return wb30Ok(combined, 200);
    }

    // When `requestedRefs` is supplied (e.g. by A3), return ONLY items matching exact
    // `(knowledgeId, revision, scope)` AND still confirmed & in-scope & ACL-readable!
    const filtered = combined.filter((item) =>
      requestedRefs.some(
        (req) =>
          req.knowledgeId === item.knowledgeId &&
          req.revision === item.revision &&
          sameWb30Space(req.scope, item.scope) &&
          sameWb30Space(req.scope, space),
      ),
    );
    return wb30Ok(Object.freeze(filtered), 200);
  }

  function getCacheStats(): KnowledgeCacheStats {
    return Object.freeze({
      entries: confirmedPrefCache.size,
      hits: cacheHits,
      misses: cacheMisses,
      invalidations: cacheInvalidations,
    });
  }

  const knowledgeRefPort: KnowledgeRefPort = Object.freeze({
    listConfirmedKnowledge,
  });

  return Object.freeze({
    knowledgeRefPort,
    store,
    getBotKnowledge,
    patchBotKnowledge,
    createPreference,
    confirmPreference,
    revokePreference,
    listPreferenceAudit,
    listConfirmedKnowledge,
    getCacheStats,
  });
}

export function createKnowledgeRefPort(
  service: KnowledgeService,
): KnowledgeRefPort {
  return service.knowledgeRefPort;
}
