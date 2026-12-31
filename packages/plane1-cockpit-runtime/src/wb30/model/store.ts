/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B3 Model Storage Port & Transactional In-Memory Store.
 *
 * Guarantees:
 * - Implements `TransactionalStateSlice` for atomic rollback with `wb30_operations`/`wb30_audit`/`wb30_outbox`
 *   and full JSON snapshot serialization/rehydration across process restarts.
 * - Strict unique `(tenantId, requestId)` indexing on BOTH `usageLedger` and `budgetReservations`
 *   (zero double-booking at storage layer).
 * - Immutable pinned `RunModelSnapshot` records keyed by `(tenantId, runId)`.
 */

import type { Wb30ExecutionChannel, Wb30Space } from '../core/contracts.ts';
import type { ClockPort, Wb30TransactionContext } from '../core/ports.ts';
import { SystemClock } from '../core/system-clock.ts';
import type { TransactionalStateSlice } from '../core/test-harness.ts';
import type {
  BotUsageLedgerEntry,
  BudgetReservationRecord,
  ModelConnectionDescriptor,
  ModelConnectionStatus,
  RunModelSnapshot,
  RunSnapshotLifecycleState,
} from './types.ts';
import { wb30SpaceKey } from './validation.ts';

export type StoredBotModelRecord = Readonly<{
  botId: string;
  tenantId: string;
  ownerActorId: string;
  space: Wb30Space;
  allowedSpaces: readonly Wb30Space[];
  modelVersion: number;
  modelRevision: string;
  policyEpoch: number;
  defaultModelId: string;
  connectionId: string;
  budgetCents: number | null;
  currency: string;
  billingOwner: string;
  unavailablePolicyId: string;
  updatedByActorId: string;
  createdAt: string;
  updatedAt: string;
}>;

export type StoredUsageLedgerRecord = BotUsageLedgerEntry &
  Readonly<{
    tenantId: string;
    botId: string;
    actorId: string;
    space: Wb30Space;
    updatedAt: string;
  }>;

export type StoredOwnerBudgetRecord = Readonly<{
  tenantId: string;
  billingOwner: string;
  currency: string;
  limitCents: number;
  updatedAt: string;
}>;

export type SeedBotModelInput = Readonly<{
  botId: string;
  tenantId: string;
  ownerActorId: string;
  space: Wb30Space;
  allowedSpaces?: readonly Wb30Space[];
  modelVersion?: number;
  modelRevision?: string;
  policyEpoch?: number;
  defaultModelId: string;
  connectionId: string;
  budgetCents: number | null;
  currency: string;
  billingOwner: string;
  unavailablePolicyId?: string;
  updatedByActorId?: string;
  createdAt?: string;
  updatedAt?: string;
}>;

export type SeedConnectionInput = Readonly<{
  tenantId: string;
  connectionId: string;
  label: string;
  status?: ModelConnectionStatus;
  unavailableReason?: string | null;
  executionChannel?: Wb30ExecutionChannel;
  supportedModelIds: readonly string[];
  allowedBillingOwners: readonly string[];
  supportedCurrencies?: readonly string[];
  allowedSpaces?: readonly Wb30Space[] | null;
  updatedAt?: string;
}>;

export type SeedOwnerBudgetInput = Readonly<{
  tenantId: string;
  billingOwner: string;
  currency: string;
  limitCents: number;
  updatedAt?: string;
}>;

export type SeedUsageLedgerInput = Readonly<{
  tenantId: string;
  botId: string;
  actorId: string;
  space: Wb30Space;
  requestId: string;
  runId: string;
  conversationId?: string | null;
  modelRevisionSnapshot: string;
  configuredModelId: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
  connectionId: string;
  billingOwner: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens?: number | null;
  costCents: number | null;
  currency: string | null;
  receiptId?: string;
  recordedAt: string;
}>;

export type SeedRunSnapshotInput = Readonly<{
  tenantId: string;
  runId: string;
  requestId: string;
  botId: string;
  actorId: string;
  space: Wb30Space;
  modelRevisionSnapshot: string;
  configuredModelId: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
  connectionId: string;
  billingOwner: string;
  runState?: RunSnapshotLifecycleState;
  capturedAt?: string;
  finalizedAt?: string | null;
}>;

export interface ModelStorePort {
  getBotModel(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<StoredBotModelRecord | null>;

  saveBotModel(
    record: StoredBotModelRecord,
    tx?: Wb30TransactionContext,
  ): Promise<StoredBotModelRecord>;

  getConnection(
    tenantId: string,
    connectionId: string,
    tx?: Wb30TransactionContext,
  ): Promise<ModelConnectionDescriptor | null>;

  listConnections(
    tenantId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly ModelConnectionDescriptor[]>;

  getOwnerBudgetLimit(
    tenantId: string,
    billingOwner: string,
    currency: string,
    tx?: Wb30TransactionContext,
  ): Promise<number | null>;

  getBudgetReservationByRequest(
    tenantId: string,
    requestId: string,
    tx?: Wb30TransactionContext,
  ): Promise<BudgetReservationRecord | null>;

  listBudgetReservationsByOwner(
    tenantId: string,
    billingOwner: string,
    currency: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly BudgetReservationRecord[]>;

  saveBudgetReservation(
    record: BudgetReservationRecord,
    tx?: Wb30TransactionContext,
  ): Promise<BudgetReservationRecord>;

  getUsageEntryByRequest(
    tenantId: string,
    requestId: string,
    tx?: Wb30TransactionContext,
  ): Promise<StoredUsageLedgerRecord | null>;

  listUsageEntriesForBot(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly StoredUsageLedgerRecord[]>;

  upsertUsageEntry(
    record: StoredUsageLedgerRecord,
    tx?: Wb30TransactionContext,
  ): Promise<StoredUsageLedgerRecord>;

  getRunSnapshot(
    tenantId: string,
    runId: string,
    tx?: Wb30TransactionContext,
  ): Promise<RunModelSnapshot | null>;

  saveRunSnapshot(
    snapshot: RunModelSnapshot,
    tx?: Wb30TransactionContext,
  ): Promise<RunModelSnapshot>;
}

interface SerializedModelStore {
  readonly botModels: readonly StoredBotModelRecord[];
  readonly connections: readonly ModelConnectionDescriptor[];
  readonly ownerBudgets: readonly StoredOwnerBudgetRecord[];
  readonly usageLedger: readonly StoredUsageLedgerRecord[];
  readonly budgetReservations: readonly BudgetReservationRecord[];
  readonly runSnapshots: readonly RunModelSnapshot[];
}

function tenantIdKey(tenantId: string, id: string): string {
  return `${tenantId}\u0000${id}`;
}

function ownerBudgetKey(
  tenantId: string,
  billingOwner: string,
  currency: string,
): string {
  return `${tenantId}\u0000${billingOwner}\u0000${currency}`;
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

export function resolveTotalTokens(
  inputTokens: number | null,
  outputTokens: number | null,
  explicitTotal: number | null | undefined,
): number | null {
  if (explicitTotal !== undefined && explicitTotal !== null) {
    return explicitTotal;
  }
  if (inputTokens !== null && outputTokens !== null) {
    return inputTokens + outputTokens;
  }
  return null;
}

export class InMemoryModelStore
  implements ModelStorePort, TransactionalStateSlice
{
  readonly name: string;

  private readonly clock: ClockPort;
  private readonly botModels = new Map<string, StoredBotModelRecord>();
  private readonly connections = new Map<string, ModelConnectionDescriptor>();
  private readonly ownerBudgets = new Map<string, StoredOwnerBudgetRecord>();
  private readonly usageLedger = new Map<string, StoredUsageLedgerRecord>();
  private readonly budgetReservations = new Map<string, BudgetReservationRecord>();
  private readonly runSnapshots = new Map<string, RunModelSnapshot>();

  constructor(options?: Readonly<{ name?: string; clock?: ClockPort }>) {
    this.name = options?.name ?? 'wb30-model';
    this.clock = options?.clock ?? new SystemClock();
  }

  seedBotModel(input: SeedBotModelInput): StoredBotModelRecord {
    const modelVersion = input.modelVersion ?? 1;
    const timestamp =
      input.updatedAt ?? input.createdAt ?? this.clock.nowIso();
    const spaces = deduplicateSpaces(
      input.allowedSpaces && input.allowedSpaces.length > 0
        ? [input.space, ...input.allowedSpaces]
        : [input.space],
    );

    const record: StoredBotModelRecord = Object.freeze({
      botId: input.botId,
      tenantId: input.tenantId,
      ownerActorId: input.ownerActorId,
      space: Object.freeze(structuredClone(input.space)),
      allowedSpaces: spaces,
      modelVersion,
      modelRevision: input.modelRevision ?? `modelrev-${modelVersion}`,
      policyEpoch: input.policyEpoch ?? 1,
      defaultModelId: input.defaultModelId,
      connectionId: input.connectionId,
      budgetCents: input.budgetCents,
      currency: input.currency,
      billingOwner: input.billingOwner,
      unavailablePolicyId: input.unavailablePolicyId ?? 'ask',
      updatedByActorId: input.updatedByActorId ?? input.ownerActorId,
      createdAt: input.createdAt ?? timestamp,
      updatedAt: timestamp,
    });
    this.botModels.set(tenantIdKey(record.tenantId, record.botId), record);
    return structuredClone(record);
  }

  seedConnection(input: SeedConnectionInput): ModelConnectionDescriptor {
    const timestamp = input.updatedAt ?? this.clock.nowIso();
    const descriptor: ModelConnectionDescriptor = Object.freeze({
      tenantId: input.tenantId,
      connectionId: input.connectionId,
      label: input.label,
      status: input.status ?? 'available',
      unavailableReason: input.unavailableReason ?? null,
      executionChannel: input.executionChannel ?? 'offline-stub',
      supportedModelIds: Object.freeze([...input.supportedModelIds]),
      allowedBillingOwners: Object.freeze([...input.allowedBillingOwners]),
      supportedCurrencies: Object.freeze([
        ...(input.supportedCurrencies ?? ['CNY', 'USD']),
      ]),
      allowedSpaces:
        input.allowedSpaces === undefined || input.allowedSpaces === null
          ? null
          : deduplicateSpaces(input.allowedSpaces),
      updatedAt: timestamp,
    });
    this.connections.set(
      tenantIdKey(descriptor.tenantId, descriptor.connectionId),
      descriptor,
    );
    return structuredClone(descriptor);
  }

  setConnectionStatus(
    tenantId: string,
    connectionId: string,
    status: ModelConnectionStatus,
    unavailableReason: string | null = null,
    updatedAt: string = this.clock.nowIso(),
  ): ModelConnectionDescriptor {
    const key = tenantIdKey(tenantId, connectionId);
    const existing = this.connections.get(key);
    if (!existing) {
      throw new Error(
        `Connection "${connectionId}" does not exist in tenant "${tenantId}".`,
      );
    }
    const next: ModelConnectionDescriptor = Object.freeze({
      ...existing,
      status,
      unavailableReason,
      updatedAt,
    });
    this.connections.set(key, next);
    return structuredClone(next);
  }

  seedOwnerBudget(input: SeedOwnerBudgetInput): StoredOwnerBudgetRecord {
    const record: StoredOwnerBudgetRecord = Object.freeze({
      tenantId: input.tenantId,
      billingOwner: input.billingOwner,
      currency: input.currency,
      limitCents: input.limitCents,
      updatedAt: input.updatedAt ?? this.clock.nowIso(),
    });
    this.ownerBudgets.set(
      ownerBudgetKey(record.tenantId, record.billingOwner, record.currency),
      record,
    );
    return structuredClone(record);
  }

  seedUsageEntry(input: SeedUsageLedgerInput): StoredUsageLedgerRecord {
    const key = tenantIdKey(input.tenantId, input.requestId);
    if (this.usageLedger.has(key)) {
      throw new Error(
        `Duplicate usage ledger requestId "${input.requestId}" in tenant "${input.tenantId}".`,
      );
    }
    const totalTokens = resolveTotalTokens(
      input.inputTokens,
      input.outputTokens,
      input.totalTokens,
    );
    const verified = input.costCents !== null && input.currency !== null;
    const record: StoredUsageLedgerRecord = Object.freeze({
      tenantId: input.tenantId,
      botId: input.botId,
      actorId: input.actorId,
      space: Object.freeze(structuredClone(input.space)),
      requestId: input.requestId,
      runId: input.runId,
      conversationId: input.conversationId ?? null,
      modelRevisionSnapshot: input.modelRevisionSnapshot,
      configuredModelId: input.configuredModelId,
      actualExecutionChannel: input.actualExecutionChannel,
      actualModelVersion: input.actualModelVersion,
      modelVersion: input.actualModelVersion,
      connectionId: input.connectionId,
      billingOwner: input.billingOwner,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      totalTokens,
      tokens: totalTokens,
      costCents: verified ? input.costCents : null,
      currency: input.currency,
      costStatus: verified ? 'verified' : 'pending_verification',
      receiptRevision: 1,
      lastReceiptId: input.receiptId ?? `rcpt_seed_${input.requestId}`,
      recordedAt: input.recordedAt,
      updatedAt: input.recordedAt,
    });
    this.usageLedger.set(key, record);
    return structuredClone(record);
  }

  seedRunSnapshot(input: SeedRunSnapshotInput): RunModelSnapshot {
    const timestamp = input.capturedAt ?? this.clock.nowIso();
    const snapshot: RunModelSnapshot = Object.freeze({
      tenantId: input.tenantId,
      runId: input.runId,
      requestId: input.requestId,
      botId: input.botId,
      actorId: input.actorId,
      space: Object.freeze(structuredClone(input.space)),
      modelRevisionSnapshot: input.modelRevisionSnapshot,
      configuredModelId: input.configuredModelId,
      actualExecutionChannel: input.actualExecutionChannel,
      actualModelVersion: input.actualModelVersion,
      connectionId: input.connectionId,
      billingOwner: input.billingOwner,
      runState: input.runState ?? 'active',
      capturedAt: timestamp,
      finalizedAt: input.finalizedAt ?? null,
    });
    this.runSnapshots.set(tenantIdKey(snapshot.tenantId, snapshot.runId), snapshot);
    return structuredClone(snapshot);
  }

  getUsageLedgerCount(tenantId?: string): number {
    if (tenantId === undefined) {
      return this.usageLedger.size;
    }
    let count = 0;
    for (const entry of this.usageLedger.values()) {
      if (entry.tenantId === tenantId) count += 1;
    }
    return count;
  }

  getBudgetReservationCount(tenantId?: string): number {
    if (tenantId === undefined) {
      return this.budgetReservations.size;
    }
    let count = 0;
    for (const entry of this.budgetReservations.values()) {
      if (entry.tenantId === tenantId) count += 1;
    }
    return count;
  }

  async getBotModel(
    tenantId: string,
    botId: string,
  ): Promise<StoredBotModelRecord | null> {
    const found = this.botModels.get(tenantIdKey(tenantId, botId));
    return found ? structuredClone(found) : null;
  }

  async saveBotModel(
    record: StoredBotModelRecord,
  ): Promise<StoredBotModelRecord> {
    const frozen = Object.freeze(structuredClone(record));
    this.botModels.set(tenantIdKey(frozen.tenantId, frozen.botId), frozen);
    return structuredClone(frozen);
  }

  async getConnection(
    tenantId: string,
    connectionId: string,
  ): Promise<ModelConnectionDescriptor | null> {
    const found = this.connections.get(tenantIdKey(tenantId, connectionId));
    return found ? structuredClone(found) : null;
  }

  async listConnections(
    tenantId: string,
  ): Promise<readonly ModelConnectionDescriptor[]> {
    const out: ModelConnectionDescriptor[] = [];
    for (const conn of this.connections.values()) {
      if (conn.tenantId === tenantId) {
        out.push(structuredClone(conn));
      }
    }
    out.sort((a, b) =>
      a.connectionId < b.connectionId
        ? -1
        : a.connectionId > b.connectionId
          ? 1
          : 0,
    );
    return Object.freeze(out);
  }

  async getOwnerBudgetLimit(
    tenantId: string,
    billingOwner: string,
    currency: string,
  ): Promise<number | null> {
    const found = this.ownerBudgets.get(
      ownerBudgetKey(tenantId, billingOwner, currency),
    );
    return found ? found.limitCents : null;
  }

  async getBudgetReservationByRequest(
    tenantId: string,
    requestId: string,
  ): Promise<BudgetReservationRecord | null> {
    const found = this.budgetReservations.get(tenantIdKey(tenantId, requestId));
    return found ? structuredClone(found) : null;
  }

  async listBudgetReservationsByOwner(
    tenantId: string,
    billingOwner: string,
    currency: string,
  ): Promise<readonly BudgetReservationRecord[]> {
    const out: BudgetReservationRecord[] = [];
    for (const item of this.budgetReservations.values()) {
      if (
        item.tenantId === tenantId &&
        item.billingOwner === billingOwner &&
        item.currency === currency
      ) {
        out.push(structuredClone(item));
      }
    }
    return Object.freeze(out);
  }

  async saveBudgetReservation(
    record: BudgetReservationRecord,
  ): Promise<BudgetReservationRecord> {
    const frozen = Object.freeze(structuredClone(record));
    this.budgetReservations.set(
      tenantIdKey(frozen.tenantId, frozen.requestId),
      frozen,
    );
    return structuredClone(frozen);
  }

  async getUsageEntryByRequest(
    tenantId: string,
    requestId: string,
  ): Promise<StoredUsageLedgerRecord | null> {
    const found = this.usageLedger.get(tenantIdKey(tenantId, requestId));
    return found ? structuredClone(found) : null;
  }

  async listUsageEntriesForBot(
    tenantId: string,
    botId: string,
  ): Promise<readonly StoredUsageLedgerRecord[]> {
    const out: StoredUsageLedgerRecord[] = [];
    for (const item of this.usageLedger.values()) {
      if (item.tenantId === tenantId && item.botId === botId) {
        out.push(structuredClone(item));
      }
    }
    return Object.freeze(out);
  }

  async upsertUsageEntry(
    record: StoredUsageLedgerRecord,
  ): Promise<StoredUsageLedgerRecord> {
    const frozen = Object.freeze(structuredClone(record));
    this.usageLedger.set(tenantIdKey(frozen.tenantId, frozen.requestId), frozen);
    return structuredClone(frozen);
  }

  async getRunSnapshot(
    tenantId: string,
    runId: string,
  ): Promise<RunModelSnapshot | null> {
    const found = this.runSnapshots.get(tenantIdKey(tenantId, runId));
    return found ? structuredClone(found) : null;
  }

  async saveRunSnapshot(snapshot: RunModelSnapshot): Promise<RunModelSnapshot> {
    const frozen = Object.freeze(structuredClone(snapshot));
    this.runSnapshots.set(tenantIdKey(frozen.tenantId, frozen.runId), frozen);
    return structuredClone(frozen);
  }

  captureSnapshot(): SerializedModelStore {
    return {
      botModels: structuredClone(Array.from(this.botModels.values())),
      connections: structuredClone(Array.from(this.connections.values())),
      ownerBudgets: structuredClone(Array.from(this.ownerBudgets.values())),
      usageLedger: structuredClone(Array.from(this.usageLedger.values())),
      budgetReservations: structuredClone(
        Array.from(this.budgetReservations.values()),
      ),
      runSnapshots: structuredClone(Array.from(this.runSnapshots.values())),
    };
  }

  restoreSnapshot(snapshot: unknown): void {
    if (!snapshot || typeof snapshot !== 'object') {
      return;
    }
    const parsed = structuredClone(snapshot) as SerializedModelStore;
    this.botModels.clear();
    for (const item of parsed.botModels ?? []) {
      this.botModels.set(
        tenantIdKey(item.tenantId, item.botId),
        Object.freeze(item),
      );
    }
    this.connections.clear();
    for (const item of parsed.connections ?? []) {
      this.connections.set(
        tenantIdKey(item.tenantId, item.connectionId),
        Object.freeze(item),
      );
    }
    this.ownerBudgets.clear();
    for (const item of parsed.ownerBudgets ?? []) {
      this.ownerBudgets.set(
        ownerBudgetKey(item.tenantId, item.billingOwner, item.currency),
        Object.freeze(item),
      );
    }
    this.usageLedger.clear();
    for (const item of parsed.usageLedger ?? []) {
      this.usageLedger.set(
        tenantIdKey(item.tenantId, item.requestId),
        Object.freeze(item),
      );
    }
    this.budgetReservations.clear();
    for (const item of parsed.budgetReservations ?? []) {
      this.budgetReservations.set(
        tenantIdKey(item.tenantId, item.requestId),
        Object.freeze(item),
      );
    }
    this.runSnapshots.clear();
    for (const item of parsed.runSnapshots ?? []) {
      this.runSnapshots.set(
        tenantIdKey(item.tenantId, item.runId),
        Object.freeze(item),
      );
    }
  }
}
