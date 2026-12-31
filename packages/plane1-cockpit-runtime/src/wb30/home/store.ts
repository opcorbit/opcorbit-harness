/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Transactional in-memory HomeStorePort with full snapshot/rollback & restart support.
 * Implements `TransactionalStateSlice` so it plugs cleanly into `createInMemoryWb30CoreHost`.
 */

import type { TransactionalStateSlice } from '../core/index.ts';
import type {
  HomeStorePort,
  StoredDecisionDeferralRecord,
  StoredDecisionOperationBinding,
  StoredDecisionRecord,
  StoredDecisionSourceRecord,
  StoredHomeBriefRecord,
  StoredHomeTaskRecord,
  StoredUnreadUpdateRecord,
} from './types.ts';

export type HomeStoreReadFaultTarget =
  | 'brief'
  | 'tasks'
  | 'decisions'
  | 'deferrals'
  | 'unreadUpdates'
  | 'decisionSource';

export interface InMemoryHomeStoreSnapshot {
  readonly version: 1;
  readonly briefs: readonly StoredHomeBriefRecord[];
  readonly tasks: readonly StoredHomeTaskRecord[];
  readonly decisions: readonly StoredDecisionRecord[];
  readonly deferrals: readonly StoredDecisionDeferralRecord[];
  readonly sources: readonly StoredDecisionSourceRecord[];
  readonly unreadUpdates: readonly StoredUnreadUpdateRecord[];
  readonly operationBindings: readonly StoredDecisionOperationBinding[];
}

function briefKey(tenantId: string, reportId: string, revision: string): string {
  return `${tenantId}\u0000${reportId}\u0000${revision}`;
}

function taskKey(tenantId: string, taskId: string): string {
  return `${tenantId}\u0000${taskId}`;
}

function decisionKey(tenantId: string, decisionId: string): string {
  return `${tenantId}\u0000${decisionId}`;
}

function deferralKey(
  tenantId: string,
  actorId: string,
  decisionId: string,
): string {
  return `${tenantId}\u0000${actorId}\u0000${decisionId}`;
}

function sourceKey(
  tenantId: string,
  decisionId: string,
  decisionVersion: number,
): string {
  return `${tenantId}\u0000${decisionId}\u0000${decisionVersion}`;
}

function updateKey(tenantId: string, updateId: string): string {
  return `${tenantId}\u0000${updateId}`;
}

function bindingKey(
  tenantId: string,
  actorId: string,
  operationId: string,
): string {
  return `${tenantId}\u0000${actorId}\u0000${operationId}`;
}

export class InMemoryHomeStore implements HomeStorePort, TransactionalStateSlice {
  readonly name = 'wb30-home-store';

  private readonly briefs = new Map<string, StoredHomeBriefRecord>();
  private readonly tasks = new Map<string, StoredHomeTaskRecord>();
  private readonly decisions = new Map<string, StoredDecisionRecord>();
  private readonly deferrals = new Map<string, StoredDecisionDeferralRecord>();
  private readonly sources = new Map<string, StoredDecisionSourceRecord>();
  private readonly unreadUpdates = new Map<string, StoredUnreadUpdateRecord>();
  private readonly operationBindings = new Map<
    string,
    StoredDecisionOperationBinding
  >();

  private readFaultInjector:
    | ((target: HomeStoreReadFaultTarget) => Error | null)
    | null = null;

  constructor(snapshot?: unknown) {
    if (snapshot !== undefined) {
      this.restoreSnapshot(snapshot);
    }
  }

  setReadFaultInjector(
    injector: ((target: HomeStoreReadFaultTarget) => Error | null) | null,
  ): void {
    this.readFaultInjector = injector;
  }

  private maybeThrowReadFault(target: HomeStoreReadFaultTarget): void {
    if (!this.readFaultInjector) {
      return;
    }
    const err = this.readFaultInjector(target);
    if (err !== null) {
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Seed helpers for deterministic fixtures & tests
  // -------------------------------------------------------------------------

  seedBrief(record: StoredHomeBriefRecord): void {
    this.briefs.set(
      briefKey(record.tenantId, record.reportId, record.revision),
      Object.freeze(structuredClone(record)),
    );
  }

  seedTask(record: StoredHomeTaskRecord): void {
    this.tasks.set(
      taskKey(record.tenantId, record.taskId),
      Object.freeze(structuredClone(record)),
    );
  }

  seedDecision(record: StoredDecisionRecord): void {
    this.decisions.set(
      decisionKey(record.tenantId, record.decisionId),
      Object.freeze(structuredClone(record)),
    );
  }

  seedDecisionSource(record: StoredDecisionSourceRecord): void {
    this.sources.set(
      sourceKey(record.tenantId, record.decisionId, record.decisionVersion),
      Object.freeze(structuredClone(record)),
    );
  }

  seedDeferral(record: StoredDecisionDeferralRecord): void {
    this.deferrals.set(
      deferralKey(record.tenantId, record.actorId, record.decisionId),
      Object.freeze(structuredClone(record)),
    );
  }

  seedUnreadUpdate(record: StoredUnreadUpdateRecord): void {
    this.unreadUpdates.set(
      updateKey(record.tenantId, record.updateId),
      Object.freeze(structuredClone(record)),
    );
  }

  seedOperationBinding(record: StoredDecisionOperationBinding): void {
    this.operationBindings.set(
      bindingKey(record.tenantId, record.actorId, record.operationId),
      Object.freeze(structuredClone(record)),
    );
  }

  // -------------------------------------------------------------------------
  // HomeStorePort implementation
  // -------------------------------------------------------------------------

  async getBriefForDay(
    tenantId: string,
    day: string,
    tz: string,
  ): Promise<readonly StoredHomeBriefRecord[]> {
    this.maybeThrowReadFault('brief');
    const out: StoredHomeBriefRecord[] = [];
    for (const brief of this.briefs.values()) {
      if (brief.tenantId === tenantId && brief.day === day && brief.tz === tz) {
        out.push(structuredClone(brief));
      }
    }
    return Object.freeze(out);
  }

  async listTasksByTenant(
    tenantId: string,
  ): Promise<readonly StoredHomeTaskRecord[]> {
    this.maybeThrowReadFault('tasks');
    const out: StoredHomeTaskRecord[] = [];
    for (const task of this.tasks.values()) {
      if (task.tenantId === tenantId) {
        out.push(structuredClone(task));
      }
    }
    return Object.freeze(out);
  }

  async getTask(
    tenantId: string,
    taskId: string,
  ): Promise<StoredHomeTaskRecord | null> {
    const found = this.tasks.get(taskKey(tenantId, taskId));
    return found ? structuredClone(found) : null;
  }

  async saveTask(task: StoredHomeTaskRecord): Promise<void> {
    this.tasks.set(
      taskKey(task.tenantId, task.taskId),
      Object.freeze(structuredClone(task)),
    );
  }

  async listDecisionsByTenant(
    tenantId: string,
  ): Promise<readonly StoredDecisionRecord[]> {
    this.maybeThrowReadFault('decisions');
    const out: StoredDecisionRecord[] = [];
    for (const decision of this.decisions.values()) {
      if (decision.tenantId === tenantId) {
        out.push(structuredClone(decision));
      }
    }
    return Object.freeze(out);
  }

  async getDecision(
    tenantId: string,
    decisionId: string,
  ): Promise<StoredDecisionRecord | null> {
    const found = this.decisions.get(decisionKey(tenantId, decisionId));
    return found ? structuredClone(found) : null;
  }

  async saveDecision(decision: StoredDecisionRecord): Promise<void> {
    this.decisions.set(
      decisionKey(decision.tenantId, decision.decisionId),
      Object.freeze(structuredClone(decision)),
    );
  }

  async listDeferralsForActor(
    tenantId: string,
    actorId: string,
  ): Promise<readonly StoredDecisionDeferralRecord[]> {
    this.maybeThrowReadFault('deferrals');
    const out: StoredDecisionDeferralRecord[] = [];
    for (const deferral of this.deferrals.values()) {
      if (deferral.tenantId === tenantId && deferral.actorId === actorId) {
        out.push(structuredClone(deferral));
      }
    }
    return Object.freeze(out);
  }

  async getDeferral(
    tenantId: string,
    actorId: string,
    decisionId: string,
  ): Promise<StoredDecisionDeferralRecord | null> {
    const found = this.deferrals.get(deferralKey(tenantId, actorId, decisionId));
    return found ? structuredClone(found) : null;
  }

  async saveDeferral(deferral: StoredDecisionDeferralRecord): Promise<void> {
    this.deferrals.set(
      deferralKey(deferral.tenantId, deferral.actorId, deferral.decisionId),
      Object.freeze(structuredClone(deferral)),
    );
  }

  async clearDeferralsForDecision(
    tenantId: string,
    decisionId: string,
    clearedAt: string,
  ): Promise<number> {
    let cleared = 0;
    for (const [key, deferral] of this.deferrals.entries()) {
      if (
        deferral.tenantId === tenantId &&
        deferral.decisionId === decisionId &&
        deferral.deferred
      ) {
        const nextVersion = deferral.version + 1;
        this.deferrals.set(
          key,
          Object.freeze({
            ...deferral,
            deferred: false,
            until: null,
            version: nextVersion,
            revision: `def-rev-${nextVersion}`,
            clearedByResolutionAt: clearedAt,
            updatedAt: clearedAt,
          }),
        );
        cleared += 1;
      }
    }
    return cleared;
  }

  async getDecisionSource(
    tenantId: string,
    decisionId: string,
    decisionVersion: number,
  ): Promise<StoredDecisionSourceRecord | null> {
    this.maybeThrowReadFault('decisionSource');
    const found = this.sources.get(
      sourceKey(tenantId, decisionId, decisionVersion),
    );
    return found ? structuredClone(found) : null;
  }

  async listUnreadUpdatesByTenant(
    tenantId: string,
  ): Promise<readonly StoredUnreadUpdateRecord[]> {
    this.maybeThrowReadFault('unreadUpdates');
    const out: StoredUnreadUpdateRecord[] = [];
    for (const update of this.unreadUpdates.values()) {
      if (update.tenantId === tenantId) {
        out.push(structuredClone(update));
      }
    }
    return Object.freeze(out);
  }

  async getDecisionOperationBinding(
    tenantId: string,
    actorId: string,
    operationId: string,
  ): Promise<StoredDecisionOperationBinding | null> {
    const found = this.operationBindings.get(
      bindingKey(tenantId, actorId, operationId),
    );
    return found ? structuredClone(found) : null;
  }

  async saveDecisionOperationBinding(
    binding: StoredDecisionOperationBinding,
  ): Promise<void> {
    this.operationBindings.set(
      bindingKey(binding.tenantId, binding.actorId, binding.operationId),
      Object.freeze(structuredClone(binding)),
    );
  }

  // -------------------------------------------------------------------------
  // TransactionalStateSlice implementation
  // -------------------------------------------------------------------------

  captureSnapshot(): InMemoryHomeStoreSnapshot {
    return {
      version: 1,
      briefs: structuredClone(Array.from(this.briefs.values())),
      tasks: structuredClone(Array.from(this.tasks.values())),
      decisions: structuredClone(Array.from(this.decisions.values())),
      deferrals: structuredClone(Array.from(this.deferrals.values())),
      sources: structuredClone(Array.from(this.sources.values())),
      unreadUpdates: structuredClone(Array.from(this.unreadUpdates.values())),
      operationBindings: structuredClone(
        Array.from(this.operationBindings.values()),
      ),
    };
  }

  restoreSnapshot(raw: unknown): void {
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const snapshot = structuredClone(raw) as InMemoryHomeStoreSnapshot;
    this.briefs.clear();
    for (const item of snapshot.briefs ?? []) {
      this.briefs.set(
        briefKey(item.tenantId, item.reportId, item.revision),
        Object.freeze(item),
      );
    }
    this.tasks.clear();
    for (const item of snapshot.tasks ?? []) {
      this.tasks.set(taskKey(item.tenantId, item.taskId), Object.freeze(item));
    }
    this.decisions.clear();
    for (const item of snapshot.decisions ?? []) {
      this.decisions.set(
        decisionKey(item.tenantId, item.decisionId),
        Object.freeze(item),
      );
    }
    this.deferrals.clear();
    for (const item of snapshot.deferrals ?? []) {
      this.deferrals.set(
        deferralKey(item.tenantId, item.actorId, item.decisionId),
        Object.freeze(item),
      );
    }
    this.sources.clear();
    for (const item of snapshot.sources ?? []) {
      this.sources.set(
        sourceKey(item.tenantId, item.decisionId, item.decisionVersion),
        Object.freeze(item),
      );
    }
    this.unreadUpdates.clear();
    for (const item of snapshot.unreadUpdates ?? []) {
      this.unreadUpdates.set(
        updateKey(item.tenantId, item.updateId),
        Object.freeze(item),
      );
    }
    this.operationBindings.clear();
    for (const item of snapshot.operationBindings ?? []) {
      this.operationBindings.set(
        bindingKey(item.tenantId, item.actorId, item.operationId),
        Object.freeze(item),
      );
    }
  }
}

export function createInMemoryHomeStore(snapshot?: unknown): InMemoryHomeStore {
  return new InMemoryHomeStore(snapshot);
}
