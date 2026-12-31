/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B1 Role Slice Types, Snapshot Read Port & Extended DTOs.
 *
 * Strictly extends frozen `../core/index.ts` contracts without mutating core
 * and owns ONLY the `botRevision` partition (zero access/model/knowledge overwrite).
 */

import type {
  CreateBotTrialResult,
  GetBotRoleResult,
  PatchBotRoleResult,
  Wb30ActorContext,
  Wb30Cmd,
  Wb30ExecutionChannel,
  Wb30Result,
  Wb30RunUsage,
  Wb30Space,
  Wb30TransactionContext,
} from '../core/index.ts';

export const WB30_ROLE_TRIAL_ISOLATION = 'profile-trial-only' as const;
export const WB30_ROLE_DEFAULT_TRIAL_DISCLOSURE =
  '仅使用本次试聊材料，不写入正式对话历史、不修改正式版本、不触发外发。本地离线合成试聊，费用 ¥0。' as const;

export type BotRoleDraftInput = Readonly<{
  name?: string;
  description?: string;
  instruction: string;
  roleLabel: string;
}>;

export type RoleRevisionHistoryEntry = Readonly<{
  botRevision: string;
  revision: string;
  version: number;
  name: string;
  description: string;
  roleLabel: string;
  label: string;
  date: string;
  createdAt: string;
  actorId: string;
  operationId: string | null;
}>;

/**
 * Immutable formal role revision snapshot consumed by Wave A1 (`THREAD`)
 * so new runs pin `latestRunBotRevision === savedRevision` and historical runs
 * stay bound to the exact snapshot active when they began.
 */
export type BotRoleRevisionSnapshot = Readonly<{
  tenantId: string;
  botId: string;
  space: Wb30Space;
  botRevision: string;
  version: number;
  name: string;
  description: string;
  instruction: string;
  roleLabel: string;
  instructionSha256: string;
  changeLabel: string;
  actorId: string;
  operationId: string | null;
  createdAt: string;
}>;

/**
 * Read-only cross-slice port for Wave A1 to pin `latestRunBotRevision`
 * on new conversation/turn runs and read historical immutable snapshots.
 */
export interface BotRoleSnapshotReadPort {
  getCurrentRoleSnapshot(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<BotRoleRevisionSnapshot>>;

  getRoleRevisionSnapshot(
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      botRevision: string;
      space?: Wb30Space | null;
    }>,
  ): Promise<Wb30Result<BotRoleRevisionSnapshot>>;
}

export type GetBotRoleInput = Readonly<{
  botId: string;
  space?: Wb30Space | null;
}>;

export type GetBotRoleViewResult = GetBotRoleResult &
  Readonly<{
    space: Wb30Space;
    name: string;
    description: string;
    trialDisclosure: string;
    canManage: boolean;
    history: readonly RoleRevisionHistoryEntry[];
  }>;

/**
 * Accepts both frozen `PatchBotRoleCmd` (with `expectedBotRevision`) and
 * `Wb30Cmd` (with `expectedRevision`) plus optional `name`/`description` updates.
 */
export type PatchBotRoleInput = Wb30Cmd &
  Readonly<{
    botId: string;
    expectedBotRevision?: string;
    draft: BotRoleDraftInput;
    changeLabel?: string;
  }>;

export type PatchBotRoleViewResult = PatchBotRoleResult &
  Readonly<{
    previousBotRevision: string;
    version: number;
    name: string;
    description: string;
    instruction: string;
    roleLabel: string;
    updatedAt: string;
    historyEntry: RoleRevisionHistoryEntry;
  }>;

/**
 * Accepts both frozen `CreateBotTrialCmd` and `Wb30Cmd` with optional
 * `name`/`description` in `draft`. Always enforces `isolation: 'profile-trial-only'`.
 */
export type CreateBotTrialInput = Wb30Cmd &
  Readonly<{
    botId: string;
    expectedBotRevision?: string;
    draft: BotRoleDraftInput;
    input: string;
    isolation: 'profile-trial-only';
  }>;

export type CreateBotTrialViewResult = CreateBotTrialResult &
  Readonly<{
    botId: string;
    baseBotRevision: string;
    trialNamespace: string;
    isolation: 'profile-trial-only';
    formalMessageCountImpact: 0;
    externalDispatchCount: 0;
    realModelCalls: 0;
    actualModelVersion: string;
    usage: Wb30RunUsage;
    createdAt: string;
  }>;

// ---------------------------------------------------------------------------
// Storage Records & Port
// ---------------------------------------------------------------------------

export type BotRoleRecord = Readonly<{
  botId: string;
  tenantId: string;
  ownerActorId: string;
  space: Wb30Space;
  allowedSpaces: readonly Wb30Space[];
  managerActorIds: readonly string[];
  botVersion: number;
  botRevision: string;
  name: string;
  description: string;
  instruction: string;
  roleLabel: string;
  trialAvailable: boolean;
  policyEpoch: number;
  createdByActorId: string;
  updatedByActorId: string;
  createdAt: string;
  updatedAt: string;
}>;

export type BotRoleRevisionRecord = BotRoleRevisionSnapshot;

export type BotTrialRecord = Readonly<{
  trialId: string;
  tenantId: string;
  actorId: string;
  botId: string;
  space: Wb30Space;
  operationId: string;
  trialNamespace: string;
  isolation: 'profile-trial-only';
  baseBotRevision: string;
  draftRevision: string;
  draftSha256: string;
  runId: string;
  requestId: string;
  inputLength: number;
  reply: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
  usage: Wb30RunUsage;
  formalMessageCountImpact: 0;
  externalDispatchCount: 0;
  realModelCalls: 0;
  createdAt: string;
}>;

export type SeedBotRoleInput = Readonly<{
  botId: string;
  tenantId: string;
  ownerActorId: string;
  space: Wb30Space;
  allowedSpaces?: readonly Wb30Space[];
  managerActorIds?: readonly string[];
  botVersion?: number;
  botRevision?: string;
  name: string;
  description?: string;
  instruction: string;
  roleLabel: string;
  trialAvailable?: boolean;
  policyEpoch?: number;
  createdByActorId?: string;
  updatedByActorId?: string;
  changeLabel?: string;
  createdAt?: string;
  updatedAt?: string;
}>;

export type ConditionalRoleUpdateResult =
  | Readonly<{
      status: 'updated';
      role: BotRoleRecord;
      revisionEntry: BotRoleRevisionRecord;
    }>
  | Readonly<{
      status: 'conflict';
      currentBotRevision: string;
    }>
  | Readonly<{
      status: 'not_found';
    }>;

export interface RoleStorePort {
  getRole(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<BotRoleRecord | null>;

  /**
   * Atomic conditional compare-and-swap on `botRevision`.
   * Succeeds ONLY when `current.botRevision === expectedBotRevision`.
   * Never overwrites a newer revision and never touches non-role partitions.
   */
  compareAndSwapRole(
    input: Readonly<{
      tenantId: string;
      botId: string;
      expectedBotRevision: string;
      nextRole: BotRoleRecord;
      revisionEntry: BotRoleRevisionRecord;
    }>,
    tx?: Wb30TransactionContext,
  ): Promise<ConditionalRoleUpdateResult>;

  listRevisions(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly BotRoleRevisionRecord[]>;

  getRevision(
    tenantId: string,
    botId: string,
    botRevision: string,
    tx?: Wb30TransactionContext,
  ): Promise<BotRoleRevisionRecord | null>;

  saveTrial(
    record: BotTrialRecord,
    tx?: Wb30TransactionContext,
  ): Promise<BotTrialRecord>;

  listTrialsByBot(
    tenantId: string,
    botId: string,
    actorId?: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly BotTrialRecord[]>;
}
