import {
  evaluatePreconditions,
  explainAndRevise,
} from './preconditions';
import {
  dispatchDualTargetHandoff,
  getCapabilityInventory,
  recordDualTargetReturn,
} from './handoffs';
import { reconcileSourceMirrors } from './mirror-reconciler';
import {
  ReconciliationDomainError,
  type CapabilityInventoryQuery,
  type CapabilityInventoryResult,
  type DispatchDualTargetHandoffInput,
  type DualTargetHandoffLedgerRecord,
  type EvaluatePreconditionsInput,
  type EvaluatePreconditionsResult,
  type ExplainAndReviseInput,
  type ExplainAndReviseResult,
  type ReconcileSourceMirrorsInput,
  type ReconcileSourceMirrorsResult,
  type RecordDualTargetReturnInput,
} from './types';

export class ReconciliationService {
  private readonly versionsByTenant = new Map<string, number>();
  private readonly reconciliationRuns = new Map<string, ReconcileSourceMirrorsResult[]>();
  private readonly handoffLedgers = new Map<string, DualTargetHandoffLedgerRecord>();
  private readonly revisionHistory = new Map<string, ExplainAndReviseResult[]>();

  getTenantVersion(tenantId: string): number {
    return this.versionsByTenant.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.versionsByTenant.set(tenantId, next);
    return next;
  }

  listReconciliationRuns(tenantId: string): ReconcileSourceMirrorsResult[] {
    return structuredClone(this.reconciliationRuns.get(tenantId) ?? []);
  }

  runSourceMirrorReconciliation(
    input: ReconcileSourceMirrorsInput,
  ): { result: ReconcileSourceMirrorsResult; version: number } {
    const result = reconcileSourceMirrors(input);
    const list = this.reconciliationRuns.get(result.tenantId) ?? [];
    list.push(result);
    this.reconciliationRuns.set(result.tenantId, list);
    const version = this.bumpTenantVersion(result.tenantId);
    return { result: structuredClone(result), version };
  }

  evaluateWorkPreconditions(
    input: EvaluatePreconditionsInput,
  ): { result: EvaluatePreconditionsResult; version: number } {
    const result = evaluatePreconditions(input);
    return {
      result: structuredClone(result),
      version: this.getTenantVersion(result.tenantId),
    };
  }

  runExplainAndRevise(
    input: ExplainAndReviseInput,
  ): { result: ExplainAndReviseResult; version: number } {
    const result = explainAndRevise(input);
    const key = `${result.tenantId}:${result.draftId}`;
    const list = this.revisionHistory.get(key) ?? [];
    list.push(result);
    this.revisionHistory.set(key, list);
    const version = result.draftMutated
      ? this.bumpTenantVersion(result.tenantId)
      : this.getTenantVersion(result.tenantId);
    return { result: structuredClone(result), version };
  }

  dispatchHandoff(
    input: DispatchDualTargetHandoffInput,
  ): { ledger: DualTargetHandoffLedgerRecord; version: number } {
    const existingKey = `${input.tenantId}:${input.handoffGroupId}`;
    if (this.handoffLedgers.has(existingKey)) {
      throw new ReconciliationDomainError(
        'HANDOFF_GROUP_EXISTS',
        `Handoff group "${input.handoffGroupId}" already exists`,
        409,
      );
    }
    const ledger = dispatchDualTargetHandoff(input);
    this.handoffLedgers.set(existingKey, ledger);
    const version = this.bumpTenantVersion(ledger.tenantId);
    return { ledger: structuredClone(ledger), version };
  }

  recordHandoffReturn(
    input: RecordDualTargetReturnInput,
  ): {
    ledger: DualTargetHandoffLedgerRecord;
    handoffReturn: ReturnType<typeof recordDualTargetReturn>['handoffReturn'];
    version: number;
  } {
    const key = `${input.tenantId}:${input.handoffGroupId}`;
    const existing = this.handoffLedgers.get(key);
    if (!existing) {
      throw new ReconciliationDomainError(
        'HANDOFF_NOT_FOUND',
        `Handoff group "${input.handoffGroupId}" not found`,
        404,
      );
    }
    const updated = recordDualTargetReturn(existing, input);
    this.handoffLedgers.set(key, updated.ledger);
    const version = this.bumpTenantVersion(input.tenantId);
    return {
      ledger: structuredClone(updated.ledger),
      handoffReturn: structuredClone(updated.handoffReturn),
      version,
    };
  }

  listHandoffLedgers(tenantId: string): DualTargetHandoffLedgerRecord[] {
    const out: DualTargetHandoffLedgerRecord[] = [];
    for (const ledger of this.handoffLedgers.values()) {
      if (ledger.tenantId === tenantId) {
        out.push(structuredClone(ledger));
      }
    }
    return out.sort((a, b) => a.handoffGroupId.localeCompare(b.handoffGroupId));
  }

  queryCapabilityInventory(
    query?: CapabilityInventoryQuery,
  ): CapabilityInventoryResult {
    return getCapabilityInventory(query);
  }
}

const globalForReconciliation = globalThis as unknown as {
  __opcorbitReconciliationService?: ReconciliationService;
};

export function getReconciliationService(): ReconciliationService {
  if (!globalForReconciliation.__opcorbitReconciliationService) {
    globalForReconciliation.__opcorbitReconciliationService =
      new ReconciliationService();
  }
  return globalForReconciliation.__opcorbitReconciliationService;
}

export function resetReconciliationService(): ReconciliationService {
  globalForReconciliation.__opcorbitReconciliationService =
    new ReconciliationService();
  return globalForReconciliation.__opcorbitReconciliationService;
}
