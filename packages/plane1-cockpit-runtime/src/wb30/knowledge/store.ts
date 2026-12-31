/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B4 Knowledge Storage Port, Library ACL Port, Source Read Port,
 * and Transactional In-Memory Store.
 *
 * Security invariants:
 * - Linking a library to a bot NEVER mutates or expands the library's original ACL.
 * - Personal spaces are strictly isolated by `(tenantId, ownerActorId)`.
 * - Implements `TransactionalStateSlice` for atomic rollback with core
 *   `wb30_operations`/`wb30_audit`/`wb30_outbox` and full snapshot restart readback.
 */

import {
  wb30Err,
  wb30Ok,
  type Wb30ActorContext,
  type Wb30PreferenceState,
  type Wb30Ref,
  type Wb30Result,
  type Wb30Space,
} from '../core/contracts.ts';
import type { ClockPort, Wb30TransactionContext } from '../core/ports.ts';
import { WB30_FORBIDDEN_KEYS } from '../core/schema.ts';
import { SystemClock } from '../core/system-clock.ts';
import type { TransactionalStateSlice } from '../core/test-harness.ts';

// ---------------------------------------------------------------------------
// Space, Ref & Prototype-Pollution-Safe Tree Utilities (Zero Cross-Slice Imports)
// ---------------------------------------------------------------------------

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(WB30_FORBIDDEN_KEYS);
const MAX_SAFE_DEPTH = 32;

function findUnsafeKeyOrCycle(
  value: unknown,
  path: string,
  depth: number,
  ancestors: WeakSet<object>,
): string | null {
  if (depth > MAX_SAFE_DEPTH) {
    return `${path} (max depth exceeded)`;
  }
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (ancestors.has(value)) {
    return `${path} (cyclic reference)`;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const hit = findUnsafeKeyOrCycle(
          value[i],
          `${path}[${i}]`,
          depth + 1,
          ancestors,
        );
        if (hit !== null) return hit;
      }
      return null;
    }

    for (const forbidden of WB30_FORBIDDEN_KEYS) {
      if (Object.hasOwn(value, forbidden)) {
        return `${path}.${forbidden}`;
      }
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEY_SET.has(key)) {
        return `${path}.${key}`;
      }
      const child = (value as Record<string, unknown>)[key];
      const hit = findUnsafeKeyOrCycle(
        child,
        `${path}.${key}`,
        depth + 1,
        ancestors,
      );
      if (hit !== null) return hit;
    }
    return null;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Rejects own `__proto__`, `constructor`, `prototype` keys and true cycles while
 * safely permitting shared immutable value references (e.g. reused `Wb30Space` constants).
 */
export function assertSafeKnowledgeInput(
  value: unknown,
  rootLabel = '$',
): Wb30Result<void> {
  const hit = findUnsafeKeyOrCycle(value, rootLabel, 0, new WeakSet<object>());
  if (hit !== null) {
    return wb30Err(
      'VALIDATION_ERROR',
      `Rejected forbidden or unsafe object key at ${hit}.`,
      { details: { path: hit } },
    );
  }
  return wb30Ok(undefined);
}

export function sameWb30Space(a: Wb30Space, b: Wb30Space): boolean {
  if (a.kind === 'personal') {
    return b.kind === 'personal';
  }
  return b.kind === 'project' && a.projectId === b.projectId;
}

export function wb30SpaceKey(space: Wb30Space): string {
  return space.kind === 'personal' ? 'personal' : `project:${space.projectId}`;
}

export function sameWb30Ref(a: Wb30Ref, b: Wb30Ref): boolean {
  return (
    sameWb30Space(a.space, b.space) &&
    a.botId === b.botId &&
    a.conversationId === b.conversationId &&
    a.messageId === b.messageId &&
    a.revision === b.revision
  );
}

function deduplicateSpaces(spaces: readonly Wb30Space[]): readonly Wb30Space[] {
  const seen = new Set<string>();
  const out: Wb30Space[] = [];
  for (const space of spaces) {
    const key = wb30SpaceKey(space);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(Object.freeze(structuredClone(space)));
    }
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// Domain Records & Ports
// ---------------------------------------------------------------------------

export type KnowledgeBotRecord = Readonly<{
  tenantId: string;
  botId: string;
  ownerActorId: string;
  allowedSpaces: readonly Wb30Space[];
  /**
   * When non-null, ONLY these actorIds possess configuration permission for this bot
   * (in addition to space authorization and writer role). When null, any writer role
   * authorized on the bot's space may configure the bot's knowledge partition.
   */
  configActorIds: readonly string[] | null;
  knowledgeVersion: number;
  knowledgeRevision: string;
  policyEpoch: number;
  updatedAt: string;
}>;

export type KnowledgeLibraryCatalogRecord = Readonly<{
  tenantId: string;
  libraryId: string;
  revision: string;
  scope: Wb30Space;
  label: string;
  excerpt: string;
  ownerActorId: string;
  /**
   * Original library ACL:
   * - For personal libraries: readable strictly by `ownerActorId` ONLY.
   * - For project libraries: when `allowedActorIds !== null`, readable ONLY by actors
   *   in `allowedActorIds` (and never by actors in `deniedActorIds`).
   * Linking a library to a bot MUST NEVER alter these fields.
   */
  allowedActorIds: readonly string[] | null;
  deniedActorIds: readonly string[];
  active: boolean;
  updatedAt: string;
}>;

export type KnowledgeLibraryAclSnapshot = Readonly<{
  tenantId: string;
  libraryId: string;
  scope: Wb30Space;
  ownerActorId: string;
  allowedActorIds: readonly string[] | null;
  deniedActorIds: readonly string[];
  active: boolean;
}>;

export type KnowledgeLibraryReadGrant = Readonly<{
  libraryId: string;
  revision: string;
  scope: Wb30Space;
  label: string;
  excerpt: string;
}>;

export interface KnowledgeLibraryAclPort {
  checkLibraryRead(
    actor: Wb30ActorContext,
    input: Readonly<{
      libraryId: string;
      scope: Wb30Space;
      expectedRevision?: string;
    }>,
  ): Promise<Wb30Result<KnowledgeLibraryReadGrant>>;
}

export type KnowledgeSourceCatalogRecord = Readonly<{
  tenantId: string;
  ref: Wb30Ref;
  sourceVersion: string;
  title: string;
  excerpt: string;
  ownerActorId: string;
  allowedActorIds: readonly string[] | null;
  deniedActorIds: readonly string[];
  available: boolean;
  updatedAt: string;
}>;

export type KnowledgeSourceReadGrant = Readonly<{
  sourceRef: Wb30Ref;
  sourceVersion: string;
  title: string;
}>;

export interface KnowledgeSourceReadPort {
  verifySourceReadable(
    actor: Wb30ActorContext,
    input: Readonly<{
      sourceRef: Wb30Ref;
      sourceVersion: string;
    }>,
  ): Promise<Wb30Result<KnowledgeSourceReadGrant>>;
}

export type BotKnowledgeLinkRecord = Readonly<{
  tenantId: string;
  botId: string;
  space: Wb30Space;
  libraryId: string;
  revision: string;
  label: string;
  linkedByActorId: string;
  knowledgeRevision: string;
  operationId: string;
  linkedAt: string;
  updatedAt: string;
}>;

export type StoredBotPreferenceRecord = Readonly<{
  tenantId: string;
  preferenceId: string;
  botId: string;
  ownerActorId: string;
  state: Wb30PreferenceState;
  scope: Wb30Space;
  sourceRef: Wb30Ref;
  sourceVersion: string;
  sourceTitle: string;
  excerpt: string;
  preferenceVersion: number;
  revision: string;
  knowledgeRevision: string;
  createdByActorId: string;
  confirmedByActorId: string | null;
  confirmedAt: string | null;
  revokedByActorId: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}>;

export type BotPreferenceAuditAction = 'created' | 'confirmed' | 'revoked';

export type BotPreferenceAuditRecord = Readonly<{
  auditId: string;
  tenantId: string;
  botId: string;
  preferenceId: string;
  action: BotPreferenceAuditAction;
  fromState: Wb30PreferenceState | null;
  toState: Wb30PreferenceState;
  scope: Wb30Space;
  sourceRef: Wb30Ref;
  sourceVersion: string;
  preferenceRevision: string;
  knowledgeRevision: string;
  actorId: string;
  operationId: string;
  createdAt: string;
}>;

export interface KnowledgeStorePort {
  getBot(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<KnowledgeBotRecord | null>;

  saveBot(
    record: KnowledgeBotRecord,
    tx?: Wb30TransactionContext,
  ): Promise<KnowledgeBotRecord>;

  listLinksForBot(
    tenantId: string,
    botId: string,
    space?: Wb30Space | null,
    tx?: Wb30TransactionContext,
  ): Promise<readonly BotKnowledgeLinkRecord[]>;

  replaceLinksForBotSpace(
    tenantId: string,
    botId: string,
    space: Wb30Space,
    links: readonly BotKnowledgeLinkRecord[],
    tx?: Wb30TransactionContext,
  ): Promise<readonly BotKnowledgeLinkRecord[]>;

  listPreferencesForBot(
    tenantId: string,
    botId: string,
    space?: Wb30Space | null,
    tx?: Wb30TransactionContext,
  ): Promise<readonly StoredBotPreferenceRecord[]>;

  getPreference(
    tenantId: string,
    preferenceId: string,
    tx?: Wb30TransactionContext,
  ): Promise<StoredBotPreferenceRecord | null>;

  savePreference(
    record: StoredBotPreferenceRecord,
    tx?: Wb30TransactionContext,
  ): Promise<StoredBotPreferenceRecord>;

  appendPreferenceAudit(
    record: BotPreferenceAuditRecord,
    tx?: Wb30TransactionContext,
  ): Promise<void>;

  listPreferenceAudit(
    tenantId: string,
    filter: Readonly<{
      botId: string;
      preferenceId?: string;
    }>,
    tx?: Wb30TransactionContext,
  ): Promise<readonly BotPreferenceAuditRecord[]>;
}

// ---------------------------------------------------------------------------
// Seed Inputs for In-Memory Store
// ---------------------------------------------------------------------------

export type SeedKnowledgeBotInput = Readonly<{
  tenantId: string;
  botId: string;
  ownerActorId: string;
  allowedSpaces: readonly Wb30Space[];
  configActorIds?: readonly string[] | null;
  knowledgeVersion?: number;
  knowledgeRevision?: string;
  policyEpoch?: number;
  updatedAt?: string;
}>;

export type SeedKnowledgeLibraryInput = Readonly<{
  tenantId: string;
  libraryId: string;
  revision?: string;
  scope: Wb30Space;
  label: string;
  excerpt?: string;
  ownerActorId: string;
  allowedActorIds?: readonly string[] | null;
  deniedActorIds?: readonly string[];
  active?: boolean;
  updatedAt?: string;
}>;

export type SeedKnowledgeSourceInput = Readonly<{
  tenantId: string;
  ref: Wb30Ref;
  sourceVersion?: string;
  title?: string;
  excerpt?: string;
  ownerActorId: string;
  allowedActorIds?: readonly string[] | null;
  deniedActorIds?: readonly string[];
  available?: boolean;
  updatedAt?: string;
}>;

// ---------------------------------------------------------------------------
// Transactional In-Memory Implementation
// ---------------------------------------------------------------------------

interface SerializedKnowledgeStore {
  readonly bots: readonly KnowledgeBotRecord[];
  readonly libraries: readonly KnowledgeLibraryCatalogRecord[];
  readonly sources: readonly KnowledgeSourceCatalogRecord[];
  readonly links: readonly BotKnowledgeLinkRecord[];
  readonly preferences: readonly StoredBotPreferenceRecord[];
  readonly preferenceAudits: readonly BotPreferenceAuditRecord[];
}

function tenantEntityKey(tenantId: string, id: string): string {
  return `${tenantId}\u0000${id}`;
}

function botSpaceLinkKey(
  tenantId: string,
  botId: string,
  space: Wb30Space,
  libraryId: string,
): string {
  return `${tenantId}\u0000${botId}\u0000${wb30SpaceKey(space)}\u0000${libraryId}`;
}

function sourceCatalogKey(tenantId: string, ref: Wb30Ref): string {
  return `${tenantId}\u0000${wb30SpaceKey(ref.space)}\u0000${ref.botId}\u0000${ref.conversationId}\u0000${ref.messageId}\u0000${ref.revision}`;
}

export class InMemoryKnowledgeStore
  implements
    KnowledgeStorePort,
    KnowledgeLibraryAclPort,
    KnowledgeSourceReadPort,
    TransactionalStateSlice
{
  readonly name: string;

  private readonly clock: ClockPort;
  private readonly bots = new Map<string, KnowledgeBotRecord>();
  private readonly libraries = new Map<string, KnowledgeLibraryCatalogRecord>();
  private readonly sources = new Map<string, KnowledgeSourceCatalogRecord>();
  private readonly links = new Map<string, BotKnowledgeLinkRecord>();
  private readonly preferences = new Map<string, StoredBotPreferenceRecord>();
  private readonly preferenceAudits: BotPreferenceAuditRecord[] = [];
  private readonly restoreListeners = new Set<() => void>();

  constructor(options?: Readonly<{ name?: string; clock?: ClockPort }>) {
    this.name = options?.name ?? 'wb30-knowledge';
    this.clock = options?.clock ?? new SystemClock();
  }

  onRestore(listener: () => void): () => void {
    this.restoreListeners.add(listener);
    return () => {
      this.restoreListeners.delete(listener);
    };
  }

  seedBot(input: SeedKnowledgeBotInput): KnowledgeBotRecord {
    const knowledgeVersion = input.knowledgeVersion ?? 1;
    const record: KnowledgeBotRecord = Object.freeze({
      tenantId: input.tenantId,
      botId: input.botId,
      ownerActorId: input.ownerActorId,
      allowedSpaces: deduplicateSpaces(input.allowedSpaces),
      configActorIds:
        input.configActorIds === undefined || input.configActorIds === null
          ? null
          : Object.freeze([...input.configActorIds]),
      knowledgeVersion,
      knowledgeRevision: input.knowledgeRevision ?? `kbrev-${knowledgeVersion}`,
      policyEpoch: input.policyEpoch ?? 1,
      updatedAt: input.updatedAt ?? this.clock.nowIso(),
    });
    this.bots.set(tenantEntityKey(record.tenantId, record.botId), record);
    return structuredClone(record);
  }

  seedLibrary(input: SeedKnowledgeLibraryInput): KnowledgeLibraryCatalogRecord {
    const record: KnowledgeLibraryCatalogRecord = Object.freeze({
      tenantId: input.tenantId,
      libraryId: input.libraryId,
      revision: input.revision ?? 'librev-1',
      scope: Object.freeze(structuredClone(input.scope)),
      label: input.label,
      excerpt: input.excerpt ?? `${input.label}（已核准知识摘要）`,
      ownerActorId: input.ownerActorId,
      allowedActorIds:
        input.allowedActorIds === undefined || input.allowedActorIds === null
          ? null
          : Object.freeze([...input.allowedActorIds]),
      deniedActorIds: Object.freeze([...(input.deniedActorIds ?? [])]),
      active: input.active ?? true,
      updatedAt: input.updatedAt ?? this.clock.nowIso(),
    });
    this.libraries.set(
      tenantEntityKey(record.tenantId, record.libraryId),
      record,
    );
    return structuredClone(record);
  }

  /**
   * Simulates an external library ACL update so tests can verify that subsequent
   * reads immediately reflect original library ACL revocations.
   */
  updateLibraryAcl(
    tenantId: string,
    libraryId: string,
    patch: Readonly<{
      allowedActorIds?: readonly string[] | null;
      deniedActorIds?: readonly string[];
      active?: boolean;
      revision?: string;
    }>,
  ): KnowledgeLibraryCatalogRecord {
    const key = tenantEntityKey(tenantId, libraryId);
    const existing = this.libraries.get(key);
    if (!existing) {
      throw new Error(`Library "${libraryId}" not found in tenant "${tenantId}".`);
    }
    const updated: KnowledgeLibraryCatalogRecord = Object.freeze({
      ...existing,
      allowedActorIds:
        patch.allowedActorIds === undefined
          ? existing.allowedActorIds
          : patch.allowedActorIds === null
            ? null
            : Object.freeze([...patch.allowedActorIds]),
      deniedActorIds:
        patch.deniedActorIds === undefined
          ? existing.deniedActorIds
          : Object.freeze([...patch.deniedActorIds]),
      active: patch.active ?? existing.active,
      revision: patch.revision ?? existing.revision,
    });
    this.libraries.set(key, updated);
    return structuredClone(updated);
  }

  snapshotLibraryAcl(
    tenantId: string,
    libraryId: string,
  ): KnowledgeLibraryAclSnapshot | null {
    const existing = this.libraries.get(tenantEntityKey(tenantId, libraryId));
    if (!existing) return null;
    return Object.freeze({
      tenantId: existing.tenantId,
      libraryId: existing.libraryId,
      scope: Object.freeze(structuredClone(existing.scope)),
      ownerActorId: existing.ownerActorId,
      allowedActorIds:
        existing.allowedActorIds === null
          ? null
          : Object.freeze([...existing.allowedActorIds]),
      deniedActorIds: Object.freeze([...existing.deniedActorIds]),
      active: existing.active,
    });
  }

  seedSource(input: SeedKnowledgeSourceInput): KnowledgeSourceCatalogRecord {
    const record: KnowledgeSourceCatalogRecord = Object.freeze({
      tenantId: input.tenantId,
      ref: Object.freeze(structuredClone(input.ref)),
      sourceVersion: input.sourceVersion ?? input.ref.revision,
      title: input.title ?? `来源 ${input.ref.conversationId}/${input.ref.messageId}`,
      excerpt: input.excerpt ?? '',
      ownerActorId: input.ownerActorId,
      allowedActorIds:
        input.allowedActorIds === undefined || input.allowedActorIds === null
          ? null
          : Object.freeze([...input.allowedActorIds]),
      deniedActorIds: Object.freeze([...(input.deniedActorIds ?? [])]),
      available: input.available ?? true,
      updatedAt: input.updatedAt ?? this.clock.nowIso(),
    });
    this.sources.set(sourceCatalogKey(record.tenantId, record.ref), record);
    return structuredClone(record);
  }

  updateSourceAccess(
    tenantId: string,
    ref: Wb30Ref,
    patch: Readonly<{
      allowedActorIds?: readonly string[] | null;
      deniedActorIds?: readonly string[];
      available?: boolean;
      sourceVersion?: string;
    }>,
  ): KnowledgeSourceCatalogRecord {
    const key = sourceCatalogKey(tenantId, ref);
    const existing = this.sources.get(key);
    if (!existing) {
      throw new Error(`Source "${ref.messageId}" not found in tenant "${tenantId}".`);
    }
    const updated: KnowledgeSourceCatalogRecord = Object.freeze({
      ...existing,
      allowedActorIds:
        patch.allowedActorIds === undefined
          ? existing.allowedActorIds
          : patch.allowedActorIds === null
            ? null
            : Object.freeze([...patch.allowedActorIds]),
      deniedActorIds:
        patch.deniedActorIds === undefined
          ? existing.deniedActorIds
          : Object.freeze([...patch.deniedActorIds]),
      available: patch.available ?? existing.available,
      sourceVersion: patch.sourceVersion ?? existing.sourceVersion,
    });
    this.sources.set(key, updated);
    return structuredClone(updated);
  }

  // -------------------------------------------------------------------------
  // KnowledgeLibraryAclPort (Read-Only ACL Evaluation — Never Expands ACL)
  // -------------------------------------------------------------------------

  async checkLibraryRead(
    actor: Wb30ActorContext,
    input: Readonly<{
      libraryId: string;
      scope: Wb30Space;
      expectedRevision?: string;
    }>,
  ): Promise<Wb30Result<KnowledgeLibraryReadGrant>> {
    const lib = this.libraries.get(
      tenantEntityKey(actor.tenantId, input.libraryId),
    );
    if (!lib || !lib.active) {
      return wb30Err(
        'NOT_FOUND',
        `Knowledge library "${input.libraryId}" was not found or is inactive.`,
      );
    }
    if (!sameWb30Space(lib.scope, input.scope)) {
      return wb30Err(
        'FORBIDDEN',
        `Knowledge library "${input.libraryId}" does not belong to the requested space.`,
      );
    }
    if (lib.deniedActorIds.includes(actor.actorId)) {
      return wb30Err(
        'FORBIDDEN',
        `Actor "${actor.actorId}" is denied read access to library "${input.libraryId}".`,
      );
    }
    if (lib.scope.kind === 'personal' && lib.ownerActorId !== actor.actorId) {
      return wb30Err(
        'FORBIDDEN',
        `Personal library "${input.libraryId}" is private to its owner.`,
      );
    }
    if (
      lib.allowedActorIds !== null &&
      !lib.allowedActorIds.includes(actor.actorId)
    ) {
      return wb30Err(
        'FORBIDDEN',
        `Actor "${actor.actorId}" does not have read permission on library "${input.libraryId}".`,
      );
    }
    if (
      input.expectedRevision !== undefined &&
      lib.revision !== input.expectedRevision
    ) {
      return wb30Err(
        'REVISION_CONFLICT',
        `Library "${input.libraryId}" revision "${input.expectedRevision}" does not match current "${lib.revision}".`,
        { currentRevision: lib.revision, retryable: false },
      );
    }

    return wb30Ok(
      Object.freeze({
        libraryId: lib.libraryId,
        revision: lib.revision,
        scope: Object.freeze(structuredClone(lib.scope)),
        label: lib.label,
        excerpt: lib.excerpt,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // KnowledgeSourceReadPort (Verifies Cited Source Readability & Version)
  // -------------------------------------------------------------------------

  async verifySourceReadable(
    actor: Wb30ActorContext,
    input: Readonly<{
      sourceRef: Wb30Ref;
      sourceVersion: string;
    }>,
  ): Promise<Wb30Result<KnowledgeSourceReadGrant>> {
    const source = this.sources.get(
      sourceCatalogKey(actor.tenantId, input.sourceRef),
    );
    if (!source || !source.available) {
      return wb30Err(
        'NOT_FOUND',
        `Cited source "${input.sourceRef.conversationId}/${input.sourceRef.messageId}" is not found or unavailable.`,
      );
    }
    if (source.deniedActorIds.includes(actor.actorId)) {
      return wb30Err(
        'FORBIDDEN',
        `Actor "${actor.actorId}" is denied read access to cited source "${input.sourceRef.messageId}".`,
      );
    }
    if (
      source.ref.space.kind === 'personal' &&
      source.ownerActorId !== actor.actorId
    ) {
      return wb30Err(
        'FORBIDDEN',
        'Personal conversation sources are strictly private to their owner.',
      );
    }
    if (
      source.allowedActorIds !== null &&
      !source.allowedActorIds.includes(actor.actorId)
    ) {
      return wb30Err(
        'FORBIDDEN',
        `Actor "${actor.actorId}" does not have read access to cited source "${input.sourceRef.messageId}".`,
      );
    }
    if (source.sourceVersion !== input.sourceVersion) {
      return wb30Err(
        'REVISION_CONFLICT',
        `Cited sourceVersion "${input.sourceVersion}" does not match authoritative version "${source.sourceVersion}".`,
        { currentRevision: source.sourceVersion, retryable: false },
      );
    }

    return wb30Ok(
      Object.freeze({
        sourceRef: Object.freeze(structuredClone(source.ref)),
        sourceVersion: source.sourceVersion,
        title: source.title,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // KnowledgeStorePort Implementation
  // -------------------------------------------------------------------------

  async getBot(
    tenantId: string,
    botId: string,
  ): Promise<KnowledgeBotRecord | null> {
    const found = this.bots.get(tenantEntityKey(tenantId, botId));
    return found ? structuredClone(found) : null;
  }

  async saveBot(record: KnowledgeBotRecord): Promise<KnowledgeBotRecord> {
    const frozen: KnowledgeBotRecord = Object.freeze(structuredClone(record));
    this.bots.set(tenantEntityKey(frozen.tenantId, frozen.botId), frozen);
    return structuredClone(frozen);
  }

  async listLinksForBot(
    tenantId: string,
    botId: string,
    space?: Wb30Space | null,
  ): Promise<readonly BotKnowledgeLinkRecord[]> {
    const out: BotKnowledgeLinkRecord[] = [];
    for (const link of this.links.values()) {
      if (link.tenantId !== tenantId || link.botId !== botId) continue;
      if (space !== undefined && space !== null && !sameWb30Space(link.space, space)) {
        continue;
      }
      out.push(structuredClone(link));
    }
    out.sort((a, b) => {
      const spaceCmp = wb30SpaceKey(a.space).localeCompare(wb30SpaceKey(b.space));
      if (spaceCmp !== 0) return spaceCmp;
      return a.libraryId < b.libraryId ? -1 : a.libraryId > b.libraryId ? 1 : 0;
    });
    return Object.freeze(out);
  }

  async replaceLinksForBotSpace(
    tenantId: string,
    botId: string,
    space: Wb30Space,
    links: readonly BotKnowledgeLinkRecord[],
  ): Promise<readonly BotKnowledgeLinkRecord[]> {
    for (const [key, existing] of this.links.entries()) {
      if (
        existing.tenantId === tenantId &&
        existing.botId === botId &&
        sameWb30Space(existing.space, space)
      ) {
        this.links.delete(key);
      }
    }
    const stored: BotKnowledgeLinkRecord[] = [];
    for (const link of links) {
      const frozen = Object.freeze(structuredClone(link));
      this.links.set(
        botSpaceLinkKey(tenantId, botId, space, frozen.libraryId),
        frozen,
      );
      stored.push(structuredClone(frozen));
    }
    return Object.freeze(stored);
  }

  async listPreferencesForBot(
    tenantId: string,
    botId: string,
    space?: Wb30Space | null,
  ): Promise<readonly StoredBotPreferenceRecord[]> {
    const out: StoredBotPreferenceRecord[] = [];
    for (const pref of this.preferences.values()) {
      if (pref.tenantId !== tenantId || pref.botId !== botId) continue;
      if (space !== undefined && space !== null && !sameWb30Space(pref.scope, space)) {
        continue;
      }
      out.push(structuredClone(pref));
    }
    out.sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt > b.updatedAt ? -1 : 1;
      }
      return a.preferenceId < b.preferenceId
        ? -1
        : a.preferenceId > b.preferenceId
          ? 1
          : 0;
    });
    return Object.freeze(out);
  }

  async getPreference(
    tenantId: string,
    preferenceId: string,
  ): Promise<StoredBotPreferenceRecord | null> {
    const found = this.preferences.get(tenantEntityKey(tenantId, preferenceId));
    return found ? structuredClone(found) : null;
  }

  async savePreference(
    record: StoredBotPreferenceRecord,
  ): Promise<StoredBotPreferenceRecord> {
    const frozen: StoredBotPreferenceRecord = Object.freeze(
      structuredClone(record),
    );
    this.preferences.set(
      tenantEntityKey(frozen.tenantId, frozen.preferenceId),
      frozen,
    );
    return structuredClone(frozen);
  }

  async appendPreferenceAudit(record: BotPreferenceAuditRecord): Promise<void> {
    this.preferenceAudits.push(Object.freeze(structuredClone(record)));
  }

  async listPreferenceAudit(
    tenantId: string,
    filter: Readonly<{
      botId: string;
      preferenceId?: string;
    }>,
  ): Promise<readonly BotPreferenceAuditRecord[]> {
    return Object.freeze(
      this.preferenceAudits
        .filter((entry) => {
          if (entry.tenantId !== tenantId) return false;
          if (entry.botId !== filter.botId) return false;
          if (
            filter.preferenceId !== undefined &&
            entry.preferenceId !== filter.preferenceId
          ) {
            return false;
          }
          return true;
        })
        .map((entry) => structuredClone(entry)),
    );
  }

  // -------------------------------------------------------------------------
  // TransactionalStateSlice Snapshot / Restore
  // -------------------------------------------------------------------------

  captureSnapshot(): SerializedKnowledgeStore {
    return {
      bots: structuredClone(Array.from(this.bots.values())),
      libraries: structuredClone(Array.from(this.libraries.values())),
      sources: structuredClone(Array.from(this.sources.values())),
      links: structuredClone(Array.from(this.links.values())),
      preferences: structuredClone(Array.from(this.preferences.values())),
      preferenceAudits: structuredClone(this.preferenceAudits),
    };
  }

  restoreSnapshot(snapshot: unknown): void {
    if (!snapshot || typeof snapshot !== 'object') {
      return;
    }
    const parsed = structuredClone(snapshot) as SerializedKnowledgeStore;

    this.bots.clear();
    for (const bot of parsed.bots ?? []) {
      this.bots.set(tenantEntityKey(bot.tenantId, bot.botId), Object.freeze(bot));
    }

    this.libraries.clear();
    for (const lib of parsed.libraries ?? []) {
      this.libraries.set(
        tenantEntityKey(lib.tenantId, lib.libraryId),
        Object.freeze(lib),
      );
    }

    this.sources.clear();
    for (const src of parsed.sources ?? []) {
      this.sources.set(sourceCatalogKey(src.tenantId, src.ref), Object.freeze(src));
    }

    this.links.clear();
    for (const link of parsed.links ?? []) {
      this.links.set(
        botSpaceLinkKey(link.tenantId, link.botId, link.space, link.libraryId),
        Object.freeze(link),
      );
    }

    this.preferences.clear();
    for (const pref of parsed.preferences ?? []) {
      this.preferences.set(
        tenantEntityKey(pref.tenantId, pref.preferenceId),
        Object.freeze(pref),
      );
    }

    this.preferenceAudits.length = 0;
    for (const audit of parsed.preferenceAudits ?? []) {
      this.preferenceAudits.push(Object.freeze(audit));
    }

    for (const listener of this.restoreListeners) {
      listener();
    }
  }
}
