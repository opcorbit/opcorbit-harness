/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B1 Role Partition Transactional In-Memory Store.
 *
 * Implements `RoleStorePort` and `TransactionalStateSlice` so role updates,
 * immutable revision history, and isolated trial records roll back atomically
 * on failure and survive snapshot-based process restart readback.
 */

import {
  SystemClock,
  sha256Hex,
  type ClockPort,
  type TransactionalStateSlice,
  type Wb30Space,
} from '../core/index.ts';
import type {
  BotRoleRecord,
  BotRoleRevisionRecord,
  BotTrialRecord,
  ConditionalRoleUpdateResult,
  RoleStorePort,
  SeedBotRoleInput,
} from './types.ts';

function spaceKey(space: Wb30Space): string {
  return space.kind === 'personal' ? 'personal' : `project:${space.projectId}`;
}

function deduplicateSpaces(spaces: readonly Wb30Space[]): readonly Wb30Space[] {
  const seen = new Set<string>();
  const out: Wb30Space[] = [];
  for (const space of spaces) {
    const key = spaceKey(space);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(Object.freeze(structuredClone(space)));
    }
  }
  return Object.freeze(out);
}

function deduplicateActorIds(actorIds: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of actorIds) {
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return Object.freeze(out);
}

function tenantBotKey(tenantId: string, botId: string): string {
  return `${tenantId}\u0000${botId}`;
}

function tenantBotRevKey(
  tenantId: string,
  botId: string,
  botRevision: string,
): string {
  return `${tenantId}\u0000${botId}\u0000${botRevision}`;
}

function tenantTrialKey(tenantId: string, trialId: string): string {
  return `${tenantId}\u0000${trialId}`;
}

interface SerializedRoleStore {
  readonly roles: readonly BotRoleRecord[];
  readonly revisions: readonly BotRoleRevisionRecord[];
  readonly trials: readonly BotTrialRecord[];
}

export class InMemoryRoleStore implements RoleStorePort, TransactionalStateSlice {
  readonly name: string;

  private readonly clock: ClockPort;
  private readonly roles = new Map<string, BotRoleRecord>();
  private readonly revisions = new Map<string, BotRoleRevisionRecord>();
  private readonly trials = new Map<string, BotTrialRecord>();

  constructor(options?: Readonly<{ name?: string; clock?: ClockPort }>) {
    this.name = options?.name ?? 'wb30-role';
    this.clock = options?.clock ?? new SystemClock();
  }

  /**
   * Seeds an initial bot role partition together with its immutable initial revision snapshot.
   */
  seedRole(input: SeedBotRoleInput): BotRoleRecord {
    const botVersion = input.botVersion ?? 1;
    const botRevision = input.botRevision ?? `botrev-${botVersion}`;
    const createdAt = input.createdAt ?? this.clock.nowIso();
    const updatedAt = input.updatedAt ?? createdAt;
    const spaces = deduplicateSpaces(
      input.allowedSpaces && input.allowedSpaces.length > 0
        ? [input.space, ...input.allowedSpaces]
        : [input.space],
    );
    const managerActorIds = deduplicateActorIds([
      input.ownerActorId,
      ...(input.managerActorIds ?? []),
    ]);

    const role: BotRoleRecord = Object.freeze({
      botId: input.botId,
      tenantId: input.tenantId,
      ownerActorId: input.ownerActorId,
      space: Object.freeze(structuredClone(input.space)),
      allowedSpaces: spaces,
      managerActorIds,
      botVersion,
      botRevision,
      name: input.name,
      description: input.description ?? '',
      instruction: input.instruction,
      roleLabel: input.roleLabel,
      trialAvailable: input.trialAvailable ?? true,
      policyEpoch: input.policyEpoch ?? 1,
      createdByActorId: input.createdByActorId ?? input.ownerActorId,
      updatedByActorId: input.updatedByActorId ?? input.ownerActorId,
      createdAt,
      updatedAt,
    });

    const initialSnapshot: BotRoleRevisionRecord = Object.freeze({
      tenantId: role.tenantId,
      botId: role.botId,
      space: role.space,
      botRevision: role.botRevision,
      version: role.botVersion,
      name: role.name,
      description: role.description,
      instruction: role.instruction,
      roleLabel: role.roleLabel,
      instructionSha256: sha256Hex(role.instruction),
      changeLabel: input.changeLabel ?? '初始角色',
      actorId: role.createdByActorId,
      operationId: null,
      createdAt: role.createdAt,
    });

    this.roles.set(tenantBotKey(role.tenantId, role.botId), role);
    this.revisions.set(
      tenantBotRevKey(role.tenantId, role.botId, role.botRevision),
      initialSnapshot,
    );
    return structuredClone(role);
  }

  async getRole(
    tenantId: string,
    botId: string,
  ): Promise<BotRoleRecord | null> {
    const found = this.roles.get(tenantBotKey(tenantId, botId));
    return found ? structuredClone(found) : null;
  }

  async compareAndSwapRole(
    input: Readonly<{
      tenantId: string;
      botId: string;
      expectedBotRevision: string;
      nextRole: BotRoleRecord;
      revisionEntry: BotRoleRevisionRecord;
    }>,
  ): Promise<ConditionalRoleUpdateResult> {
    const key = tenantBotKey(input.tenantId, input.botId);
    const current = this.roles.get(key);
    if (!current) {
      return Object.freeze({ status: 'not_found' });
    }
    if (current.botRevision !== input.expectedBotRevision) {
      return Object.freeze({
        status: 'conflict',
        currentBotRevision: current.botRevision,
      });
    }

    const revKey = tenantBotRevKey(
      input.tenantId,
      input.botId,
      input.revisionEntry.botRevision,
    );
    if (this.revisions.has(revKey)) {
      return Object.freeze({
        status: 'conflict',
        currentBotRevision: current.botRevision,
      });
    }

    const frozenRole: BotRoleRecord = Object.freeze(structuredClone(input.nextRole));
    const frozenRev: BotRoleRevisionRecord = Object.freeze(
      structuredClone(input.revisionEntry),
    );

    this.roles.set(key, frozenRole);
    this.revisions.set(revKey, frozenRev);

    return Object.freeze({
      status: 'updated',
      role: structuredClone(frozenRole),
      revisionEntry: structuredClone(frozenRev),
    });
  }

  async listRevisions(
    tenantId: string,
    botId: string,
  ): Promise<readonly BotRoleRevisionRecord[]> {
    const list: BotRoleRevisionRecord[] = [];
    for (const entry of this.revisions.values()) {
      if (entry.tenantId === tenantId && entry.botId === botId) {
        list.push(structuredClone(entry));
      }
    }
    list.sort((a, b) => b.version - a.version);
    return Object.freeze(list);
  }

  async getRevision(
    tenantId: string,
    botId: string,
    botRevision: string,
  ): Promise<BotRoleRevisionRecord | null> {
    const found = this.revisions.get(tenantBotRevKey(tenantId, botId, botRevision));
    return found ? structuredClone(found) : null;
  }

  async saveTrial(record: BotTrialRecord): Promise<BotTrialRecord> {
    const frozen: BotTrialRecord = Object.freeze(structuredClone(record));
    this.trials.set(tenantTrialKey(frozen.tenantId, frozen.trialId), frozen);
    return structuredClone(frozen);
  }

  async listTrialsByBot(
    tenantId: string,
    botId: string,
    actorId?: string,
  ): Promise<readonly BotTrialRecord[]> {
    const list: BotTrialRecord[] = [];
    for (const trial of this.trials.values()) {
      if (trial.tenantId !== tenantId || trial.botId !== botId) {
        continue;
      }
      if (actorId !== undefined && trial.actorId !== actorId) {
        continue;
      }
      list.push(structuredClone(trial));
    }
    list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return Object.freeze(list);
  }

  captureSnapshot(): SerializedRoleStore {
    return {
      roles: structuredClone(Array.from(this.roles.values())),
      revisions: structuredClone(Array.from(this.revisions.values())),
      trials: structuredClone(Array.from(this.trials.values())),
    };
  }

  restoreSnapshot(raw: unknown): void {
    this.roles.clear();
    this.revisions.clear();
    this.trials.clear();
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const snapshot = raw as SerializedRoleStore;
    for (const role of structuredClone(snapshot.roles ?? [])) {
      this.roles.set(tenantBotKey(role.tenantId, role.botId), Object.freeze(role));
    }
    for (const rev of structuredClone(snapshot.revisions ?? [])) {
      this.revisions.set(
        tenantBotRevKey(rev.tenantId, rev.botId, rev.botRevision),
        Object.freeze(rev),
      );
    }
    for (const trial of structuredClone(snapshot.trials ?? [])) {
      this.trials.set(
        tenantTrialKey(trial.tenantId, trial.trialId),
        Object.freeze(trial),
      );
    }
  }
}
