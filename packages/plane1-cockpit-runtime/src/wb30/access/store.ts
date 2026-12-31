/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B2 Access Storage Port & Transactional In-Memory Store.
 *
 * Implements `TransactionalStateSlice` so all permission mutations, immutable audit entries,
 * and single-action confirmation consumptions roll back atomically on transaction failure
 * and survive snapshot-based process restart readback.
 */

import type {
  Wb30ActorContext,
  Wb30ErrorCode,
  Wb30HttpStatus,
  Wb30Space,
  Wb30ToolAccessMode,
} from '../core/contracts.ts';
import { sanitizeWb30AuditMetadata } from '../core/idempotency.ts';
import type { ClockPort, Wb30TransactionContext } from '../core/ports.ts';
import { SystemClock } from '../core/system-clock.ts';
import type { TransactionalStateSlice } from '../core/test-harness.ts';
import {
  deduplicateWb30Spaces,
  defaultSpaceGrantId,
  defaultToolGrantId,
  normalizeToolAccessMode,
  wb30SpaceKey,
} from './policy.ts';

export type AccessSkillRecord = Readonly<{
  skillId: string;
  label: string;
  description: string;
  enabled: boolean;
  editable: boolean;
}>;

export type AccessToolRecord = Readonly<{
  toolId: string;
  label: string;
  description: string;
  mode: Wb30ToolAccessMode;
  ceilingMode: Wb30ToolAccessMode;
  requiresWriteRole: boolean;
  grantId: string;
}>;

export type BotAccessRecord = Readonly<{
  botId: string;
  tenantId: string;
  ownerActorId: string;
  permissionVersion: number;
  permissionRevision: string;
  policyEpoch: number;
  skills: readonly AccessSkillRecord[];
  tools: readonly AccessToolRecord[];
  locations: readonly Wb30Space[];
  /**
   * Immutable server-authorized grant ceiling for this bot.
   * NEVER expanded by toggling skills, patching access, or structure-only bot copies.
   */
  baseGrantIds: readonly string[];
  copiedFromBotId: string | null;
  updatedByActorId: string;
  createdAt: string;
  updatedAt: string;
}>;

export type SubjectPolicyRecord = Readonly<{
  tenantId: string;
  actorId: string;
  /** Optional spaceKey (`personal` or `project:<id>`); null applies as tenant-wide default. */
  spaceKey: string | null;
  toolModes: Readonly<Record<string, Wb30ToolAccessMode>>;
  grantIds: readonly string[] | null;
}>;

export type ProjectPolicyRecord = Readonly<{
  tenantId: string;
  space: Wb30Space;
  spaceKey: string;
  toolModes: Readonly<Record<string, Wb30ToolAccessMode>>;
  /** Optional explicit allowlist of botIds permitted to run in this space. */
  allowedBotIds: readonly string[] | null;
  grantIds: readonly string[] | null;
}>;

export type AccessAuditEventKind = 'access_patch' | 'tool_access_denied';

export type StoredAccessAuditEntry = Readonly<{
  auditId: string;
  tenantId: string;
  botId: string;
  actorId: string;
  actorRole: Wb30ActorContext['role'];
  operationId: string;
  eventKind: AccessAuditEventKind;
  space: Wb30Space;
  toolId: string | null;
  actionName: string | null;
  outcome: 'committed' | 'denied';
  httpStatus: Wb30HttpStatus;
  errorCode: Wb30ErrorCode | null;
  permissionRevision: string;
  summary: string;
  before: Readonly<Record<string, unknown>>;
  after: Readonly<Record<string, unknown>>;
  at: string;
}>;

export type ConsumedConfirmationRecord = Readonly<{
  tenantId: string;
  actorId: string;
  confirmationId: string;
  actionId: string;
  botId: string;
  toolId: string;
  space: Wb30Space;
  permissionRevision: string;
  consumedAt: string;
}>;

export type SeedBotAccessSkillInput = Readonly<{
  skillId: string;
  label: string;
  description?: string;
  enabled: boolean;
  editable?: boolean;
}>;

export type SeedBotAccessToolInput = Readonly<{
  toolId: string;
  label: string;
  description?: string;
  mode: Wb30ToolAccessMode;
  ceilingMode?: Wb30ToolAccessMode;
  requiresWriteRole?: boolean;
  grantId?: string;
}>;

export type SeedBotAccessInput = Readonly<{
  botId: string;
  tenantId: string;
  ownerActorId: string;
  permissionVersion?: number;
  permissionRevision?: string;
  policyEpoch?: number;
  skills: readonly SeedBotAccessSkillInput[];
  tools: readonly SeedBotAccessToolInput[];
  locations: readonly Wb30Space[];
  baseGrantIds?: readonly string[];
  copiedFromBotId?: string | null;
  updatedByActorId?: string;
  createdAt?: string;
  updatedAt?: string;
}>;

export type SeedSubjectPolicyInput = Readonly<{
  tenantId: string;
  actorId: string;
  space?: Wb30Space | null;
  toolModes: Readonly<Record<string, Wb30ToolAccessMode>>;
  grantIds?: readonly string[] | null;
}>;

export type SeedProjectPolicyInput = Readonly<{
  tenantId: string;
  space: Wb30Space;
  toolModes: Readonly<Record<string, Wb30ToolAccessMode>>;
  allowedBotIds?: readonly string[] | null;
  grantIds?: readonly string[] | null;
}>;

export type AccessAuditFilter = Readonly<{
  botId?: string;
  actorId?: string;
  space?: Wb30Space;
  eventKind?: AccessAuditEventKind;
  outcome?: 'committed' | 'denied';
  toolId?: string;
}>;

export interface AccessStorePort {
  getBotAccess(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<BotAccessRecord | null>;

  saveBotAccess(
    record: BotAccessRecord,
    tx?: Wb30TransactionContext,
  ): Promise<BotAccessRecord>;

  getSubjectPolicy(
    tenantId: string,
    actorId: string,
    space: Wb30Space,
    tx?: Wb30TransactionContext,
  ): Promise<SubjectPolicyRecord | null>;

  getProjectPolicy(
    tenantId: string,
    space: Wb30Space,
    tx?: Wb30TransactionContext,
  ): Promise<ProjectPolicyRecord | null>;

  appendAudit(
    entry: StoredAccessAuditEntry,
    tx?: Wb30TransactionContext,
  ): Promise<void>;

  listAudits(
    tenantId: string,
    filter?: AccessAuditFilter,
    tx?: Wb30TransactionContext,
  ): Promise<readonly StoredAccessAuditEntry[]>;

  /**
   * Atomically records a single-action confirmation as consumed.
   * Returns `{ consumed: false, existing }` if this confirmationId was already used.
   */
  tryConsumeConfirmation(
    record: ConsumedConfirmationRecord,
    tx?: Wb30TransactionContext,
  ): Promise<
    | Readonly<{ consumed: true; record: ConsumedConfirmationRecord }>
    | Readonly<{ consumed: false; existing: ConsumedConfirmationRecord }>
  >;
}

interface SerializedAccessStore {
  readonly bots: readonly BotAccessRecord[];
  readonly subjectPolicies: readonly SubjectPolicyRecord[];
  readonly projectPolicies: readonly ProjectPolicyRecord[];
  readonly audits: readonly StoredAccessAuditEntry[];
  readonly consumedConfirmations: readonly ConsumedConfirmationRecord[];
}

function botMapKey(tenantId: string, botId: string): string {
  return `${tenantId}\u0000${botId}`;
}

function subjectPolicyMapKey(
  tenantId: string,
  actorId: string,
  spaceKey: string | null,
): string {
  return `${tenantId}\u0000${actorId}\u0000${spaceKey ?? '*'}`;
}

function projectPolicyMapKey(tenantId: string, spaceKey: string): string {
  return `${tenantId}\u0000${spaceKey}`;
}

function confirmationMapKey(
  tenantId: string,
  actorId: string,
  confirmationId: string,
): string {
  return `${tenantId}\u0000${actorId}\u0000${confirmationId}`;
}

function freezeToolModes(
  raw: Readonly<Record<string, Wb30ToolAccessMode>>,
): Readonly<Record<string, Wb30ToolAccessMode>> {
  const out: Record<string, Wb30ToolAccessMode> = {};
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(raw, key)) continue;
    out[key] = normalizeToolAccessMode(raw[key]);
  }
  return Object.freeze(out);
}

export class InMemoryAccessStore
  implements AccessStorePort, TransactionalStateSlice
{
  readonly name = 'wb30-access';

  private readonly clock: ClockPort;
  private readonly bots = new Map<string, BotAccessRecord>();
  private readonly subjectPolicies = new Map<string, SubjectPolicyRecord>();
  private readonly projectPolicies = new Map<string, ProjectPolicyRecord>();
  private readonly audits: StoredAccessAuditEntry[] = [];
  private readonly consumedConfirmations = new Map<
    string,
    ConsumedConfirmationRecord
  >();

  constructor(options?: Readonly<{ clock?: ClockPort }>) {
    this.clock = options?.clock ?? new SystemClock();
  }

  seedBotAccess(input: SeedBotAccessInput): BotAccessRecord {
    const version = input.permissionVersion ?? 1;
    const permissionRevision = input.permissionRevision ?? `perm-v${version}`;
    const locations = deduplicateWb30Spaces(input.locations);

    const skills: readonly AccessSkillRecord[] = Object.freeze(
      input.skills.map((s) =>
        Object.freeze({
          skillId: s.skillId,
          label: s.label,
          description: s.description ?? '',
          enabled: Boolean(s.enabled),
          editable: s.editable ?? true,
        }),
      ),
    );

    const tools: readonly AccessToolRecord[] = Object.freeze(
      input.tools.map((t) => {
        const ceilingMode = normalizeToolAccessMode(t.ceilingMode ?? 'allow');
        const mode = normalizeToolAccessMode(t.mode);
        const defaultWriteRole =
          t.toolId === 'write' || t.toolId === 'send' || t.toolId === 'artifact_save';
        return Object.freeze({
          toolId: t.toolId,
          label: t.label,
          description: t.description ?? '',
          mode,
          ceilingMode,
          requiresWriteRole: t.requiresWriteRole ?? defaultWriteRole,
          grantId: t.grantId ?? defaultToolGrantId(t.toolId),
        });
      }),
    );

    const derivedBaseGrants =
      input.baseGrantIds !== undefined
        ? Array.from(new Set(input.baseGrantIds))
        : [
            ...locations.map((loc) => defaultSpaceGrantId(loc)),
            ...tools
              .filter((t) => t.ceilingMode !== 'deny')
              .map((t) => t.grantId),
          ];
    derivedBaseGrants.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const now = input.createdAt ?? this.clock.nowIso();
    const record: BotAccessRecord = Object.freeze({
      botId: input.botId,
      tenantId: input.tenantId,
      ownerActorId: input.ownerActorId,
      permissionVersion: version,
      permissionRevision,
      policyEpoch: input.policyEpoch ?? 1,
      skills,
      tools,
      locations,
      baseGrantIds: Object.freeze(derivedBaseGrants),
      copiedFromBotId: input.copiedFromBotId ?? null,
      updatedByActorId: input.updatedByActorId ?? input.ownerActorId,
      createdAt: now,
      updatedAt: input.updatedAt ?? now,
    });

    this.bots.set(botMapKey(record.tenantId, record.botId), record);
    return structuredClone(record);
  }

  setSubjectPolicy(input: SeedSubjectPolicyInput): SubjectPolicyRecord {
    const spaceKey =
      input.space !== undefined && input.space !== null
        ? wb30SpaceKey(input.space)
        : null;
    const record: SubjectPolicyRecord = Object.freeze({
      tenantId: input.tenantId,
      actorId: input.actorId,
      spaceKey,
      toolModes: freezeToolModes(input.toolModes),
      grantIds:
        input.grantIds !== undefined && input.grantIds !== null
          ? Object.freeze([...new Set(input.grantIds)].sort())
          : null,
    });
    this.subjectPolicies.set(
      subjectPolicyMapKey(record.tenantId, record.actorId, record.spaceKey),
      record,
    );
    return structuredClone(record);
  }

  setProjectPolicy(input: SeedProjectPolicyInput): ProjectPolicyRecord {
    const spaceKey = wb30SpaceKey(input.space);
    const space: Wb30Space =
      input.space.kind === 'personal'
        ? Object.freeze({ kind: 'personal' as const })
        : Object.freeze({ kind: 'project' as const, projectId: input.space.projectId });
    const record: ProjectPolicyRecord = Object.freeze({
      tenantId: input.tenantId,
      space,
      spaceKey,
      toolModes: freezeToolModes(input.toolModes),
      allowedBotIds:
        input.allowedBotIds !== undefined && input.allowedBotIds !== null
          ? Object.freeze([...new Set(input.allowedBotIds)].sort())
          : null,
      grantIds:
        input.grantIds !== undefined && input.grantIds !== null
          ? Object.freeze([...new Set(input.grantIds)].sort())
          : null,
    });
    this.projectPolicies.set(
      projectPolicyMapKey(record.tenantId, record.spaceKey),
      record,
    );
    return structuredClone(record);
  }

  async getBotAccess(
    tenantId: string,
    botId: string,
  ): Promise<BotAccessRecord | null> {
    const found = this.bots.get(botMapKey(tenantId, botId));
    return found ? structuredClone(found) : null;
  }

  async saveBotAccess(record: BotAccessRecord): Promise<BotAccessRecord> {
    const frozen = Object.freeze(structuredClone(record));
    this.bots.set(botMapKey(frozen.tenantId, frozen.botId), frozen);
    return structuredClone(frozen);
  }

  async getSubjectPolicy(
    tenantId: string,
    actorId: string,
    space: Wb30Space,
  ): Promise<SubjectPolicyRecord | null> {
    const spaceKey = wb30SpaceKey(space);
    const spaceSpecific = this.subjectPolicies.get(
      subjectPolicyMapKey(tenantId, actorId, spaceKey),
    );
    const tenantDefault = this.subjectPolicies.get(
      subjectPolicyMapKey(tenantId, actorId, null),
    );
    if (!spaceSpecific && !tenantDefault) {
      return null;
    }
    if (!spaceSpecific) {
      return structuredClone(tenantDefault!);
    }
    if (!tenantDefault) {
      return structuredClone(spaceSpecific);
    }

    // Intersect tenant-wide default and space-specific overrides when both exist.
    const mergedToolModes: Record<string, Wb30ToolAccessMode> = {};
    const allTools = new Set([
      ...Object.keys(tenantDefault.toolModes),
      ...Object.keys(spaceSpecific.toolModes),
    ]);
    for (const toolId of allTools) {
      const a = Object.hasOwn(tenantDefault.toolModes, toolId)
        ? tenantDefault.toolModes[toolId]
        : undefined;
      const b = Object.hasOwn(spaceSpecific.toolModes, toolId)
        ? spaceSpecific.toolModes[toolId]
        : undefined;
      if (a === undefined) {
        mergedToolModes[toolId] = normalizeToolAccessMode(b);
      } else if (b === undefined) {
        mergedToolModes[toolId] = normalizeToolAccessMode(a);
      } else if (a === 'deny' || b === 'deny') {
        mergedToolModes[toolId] = 'deny';
      } else if (a === 'confirm' || b === 'confirm') {
        mergedToolModes[toolId] = 'confirm';
      } else {
        mergedToolModes[toolId] = 'allow';
      }
    }

    let mergedGrants: readonly string[] | null = null;
    if (tenantDefault.grantIds !== null && spaceSpecific.grantIds !== null) {
      const specificSet = new Set(spaceSpecific.grantIds);
      mergedGrants = Object.freeze(
        tenantDefault.grantIds.filter((g) => specificSet.has(g)),
      );
    } else {
      mergedGrants = spaceSpecific.grantIds ?? tenantDefault.grantIds;
    }

    return Object.freeze({
      tenantId,
      actorId,
      spaceKey,
      toolModes: Object.freeze(mergedToolModes),
      grantIds: mergedGrants,
    });
  }

  async getProjectPolicy(
    tenantId: string,
    space: Wb30Space,
  ): Promise<ProjectPolicyRecord | null> {
    const found = this.projectPolicies.get(
      projectPolicyMapKey(tenantId, wb30SpaceKey(space)),
    );
    return found ? structuredClone(found) : null;
  }

  async appendAudit(entry: StoredAccessAuditEntry): Promise<void> {
    const sanitized: StoredAccessAuditEntry = Object.freeze({
      ...structuredClone(entry),
      before: sanitizeWb30AuditMetadata(entry.before),
      after: sanitizeWb30AuditMetadata(entry.after),
    });
    this.audits.push(sanitized);
  }

  async listAudits(
    tenantId: string,
    filter?: AccessAuditFilter,
  ): Promise<readonly StoredAccessAuditEntry[]> {
    const targetSpaceKey = filter?.space ? wb30SpaceKey(filter.space) : null;
    return Object.freeze(
      this.audits
        .filter((entry) => {
          if (entry.tenantId !== tenantId) return false;
          if (filter?.botId !== undefined && entry.botId !== filter.botId) {
            return false;
          }
          if (filter?.actorId !== undefined && entry.actorId !== filter.actorId) {
            return false;
          }
          if (
            targetSpaceKey !== null &&
            wb30SpaceKey(entry.space) !== targetSpaceKey
          ) {
            return false;
          }
          if (
            filter?.eventKind !== undefined &&
            entry.eventKind !== filter.eventKind
          ) {
            return false;
          }
          if (filter?.outcome !== undefined && entry.outcome !== filter.outcome) {
            return false;
          }
          if (filter?.toolId !== undefined && entry.toolId !== filter.toolId) {
            return false;
          }
          return true;
        })
        .map((entry) => structuredClone(entry)),
    );
  }

  async tryConsumeConfirmation(
    record: ConsumedConfirmationRecord,
  ): Promise<
    | Readonly<{ consumed: true; record: ConsumedConfirmationRecord }>
    | Readonly<{ consumed: false; existing: ConsumedConfirmationRecord }>
  > {
    const key = confirmationMapKey(
      record.tenantId,
      record.actorId,
      record.confirmationId,
    );
    const existing = this.consumedConfirmations.get(key);
    if (existing) {
      return Object.freeze({
        consumed: false,
        existing: structuredClone(existing),
      });
    }
    const frozen = Object.freeze(structuredClone(record));
    this.consumedConfirmations.set(key, frozen);
    return Object.freeze({
      consumed: true,
      record: structuredClone(frozen),
    });
  }

  captureSnapshot(): SerializedAccessStore {
    return {
      bots: structuredClone(Array.from(this.bots.values())),
      subjectPolicies: structuredClone(Array.from(this.subjectPolicies.values())),
      projectPolicies: structuredClone(Array.from(this.projectPolicies.values())),
      audits: structuredClone(this.audits),
      consumedConfirmations: structuredClone(
        Array.from(this.consumedConfirmations.values()),
      ),
    };
  }

  restoreSnapshot(raw: unknown): void {
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const snapshot = raw as SerializedAccessStore;
    this.bots.clear();
    for (const bot of structuredClone(snapshot.bots ?? [])) {
      this.bots.set(botMapKey(bot.tenantId, bot.botId), Object.freeze(bot));
    }
    this.subjectPolicies.clear();
    for (const policy of structuredClone(snapshot.subjectPolicies ?? [])) {
      this.subjectPolicies.set(
        subjectPolicyMapKey(policy.tenantId, policy.actorId, policy.spaceKey),
        Object.freeze(policy),
      );
    }
    this.projectPolicies.clear();
    for (const policy of structuredClone(snapshot.projectPolicies ?? [])) {
      this.projectPolicies.set(
        projectPolicyMapKey(policy.tenantId, policy.spaceKey),
        Object.freeze(policy),
      );
    }
    this.audits.length = 0;
    for (const entry of structuredClone(snapshot.audits ?? [])) {
      this.audits.push(Object.freeze(entry));
    }
    this.consumedConfirmations.clear();
    for (const item of structuredClone(snapshot.consumedConfirmations ?? [])) {
      this.consumedConfirmations.set(
        confirmationMapKey(item.tenantId, item.actorId, item.confirmationId),
        Object.freeze(item),
      );
    }
  }
}
