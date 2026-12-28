import {
  computeMorningEveningDiffAndCarryover,
  generateSyntheticEveningBrief,
  generateSyntheticMorningBrief,
  processDailyDecisionAction,
} from './briefs';
import {
  DailyDomainError,
  type DailyDecisionActionInput,
  type DailyDecisionRecord,
  type EveningBriefRecord,
  type EveningItemOutcome,
  type GenerateEveningBriefInput,
  type GenerateMorningBriefInput,
  type MorningBriefRecord,
  type MorningEveningDiffResult,
} from './types';

export class DailyBriefService {
  private readonly versionsByTenant = new Map<string, number>();
  private readonly morningBriefs = new Map<string, MorningBriefRecord>();
  private readonly eveningBriefs = new Map<string, EveningBriefRecord>();
  private readonly decisionsByDate = new Map<string, DailyDecisionRecord[]>();
  private readonly createdTodoSignals = new Map<string, Set<string>>();

  getTenantVersion(tenantId: string): number {
    return this.versionsByTenant.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.versionsByTenant.set(tenantId, next);
    return next;
  }

  private dayKey(tenantId: string, projectId: string, businessDate: string): string {
    return `${tenantId}::${projectId}::${businessDate}`;
  }

  createOrRefreshMorningBrief(
    input: GenerateMorningBriefInput,
  ): { brief: MorningBriefRecord; version: number } {
    const key = this.dayKey(input.tenantId, input.projectId, input.businessDate);
    const existing = this.morningBriefs.get(key);
    const brief = generateSyntheticMorningBrief({
      ...input,
      previousMorningBrief:
        input.previousMorningBrief ??
        (existing
          ? {
              briefId: existing.snapshot.briefId,
              briefVersion: existing.briefVersion,
              itemKeys: existing.originWorkItemKeys,
              pendingSourceIds: existing.pendingSourceGaps.map((g) => g.sourceId),
            }
          : null),
    });

    this.morningBriefs.set(key, brief);
    const version = this.bumpTenantVersion(input.tenantId);
    return { brief: structuredClone(brief), version };
  }

  createEveningBrief(
    input: GenerateEveningBriefInput,
  ): { brief: EveningBriefRecord; version: number } {
    const key = this.dayKey(input.tenantId, input.projectId, input.businessDate);
    const existingDecisions = this.decisionsByDate.get(key) ?? [];
    const latestDecisionAt =
      input.latestEveningDecisionAt ??
      (existingDecisions.length > 0
        ? existingDecisions.reduce(
            (latest, cur) =>
              Date.parse(cur.decidedAt) > Date.parse(latest)
                ? cur.decidedAt
                : latest,
            existingDecisions[0]!.decidedAt,
          )
        : null);

    const brief = generateSyntheticEveningBrief({
      ...input,
      latestEveningDecisionAt: latestDecisionAt,
    });
    this.eveningBriefs.set(key, brief);
    const version = this.bumpTenantVersion(input.tenantId);
    return { brief: structuredClone(brief), version };
  }

  applyDecision(
    input: DailyDecisionActionInput,
  ): { decision: DailyDecisionRecord; version: number } {
    const key = this.dayKey(input.tenantId, input.projectId, input.businessDate);
    const signalSet = this.createdTodoSignals.get(input.tenantId) ?? new Set<string>();

    const decision = processDailyDecisionAction({
      ...input,
      existingTodoSignalKeys: [
        ...(input.existingTodoSignalKeys ?? []),
        ...signalSet,
      ],
    });

    if (input.actionType === 'convert_signal_to_todo') {
      signalSet.add(input.sourceSignalKey ?? input.itemKey);
      this.createdTodoSignals.set(input.tenantId, signalSet);
    }

    const list = this.decisionsByDate.get(key) ?? [];
    list.push(decision);
    this.decisionsByDate.set(key, list);

    const version = this.bumpTenantVersion(input.tenantId);
    return { decision: structuredClone(decision), version };
  }

  computeDiff(params: {
    tenantId: string;
    projectId: string;
    businessDate: string;
    manualFallbackOutcomes?: EveningItemOutcome[];
    computedAt?: string;
  }): MorningEveningDiffResult {
    const key = this.dayKey(params.tenantId, params.projectId, params.businessDate);
    const morningBrief = this.morningBriefs.get(key);
    if (!morningBrief) {
      throw new DailyDomainError(
        'MORNING_BRIEF_NOT_FOUND',
        `Morning brief not found for ${params.businessDate}`,
        404,
      );
    }
    const eveningBrief = this.eveningBriefs.get(key) ?? null;
    return computeMorningEveningDiffAndCarryover({
      morningBrief,
      eveningBrief,
      manualFallbackOutcomes: params.manualFallbackOutcomes,
      computedAt: params.computedAt,
    });
  }

  getBriefBundle(params: {
    tenantId: string;
    projectId: string;
    businessDate: string;
  }): {
    morningBrief: MorningBriefRecord | null;
    eveningBrief: EveningBriefRecord | null;
    decisions: DailyDecisionRecord[];
    diff: MorningEveningDiffResult | null;
    version: number;
  } {
    const key = this.dayKey(params.tenantId, params.projectId, params.businessDate);
    const morningBrief = this.morningBriefs.get(key) ?? null;
    const eveningBrief = this.eveningBriefs.get(key) ?? null;
    const decisions = this.decisionsByDate.get(key) ?? [];
    const diff =
      morningBrief && eveningBrief
        ? computeMorningEveningDiffAndCarryover({ morningBrief, eveningBrief })
        : null;

    return {
      morningBrief: morningBrief ? structuredClone(morningBrief) : null,
      eveningBrief: eveningBrief ? structuredClone(eveningBrief) : null,
      decisions: structuredClone(decisions),
      diff,
      version: this.getTenantVersion(params.tenantId),
    };
  }
}

const globalForDaily = globalThis as unknown as {
  __opcorbitDailyBriefService?: DailyBriefService;
};

export function getDailyBriefService(): DailyBriefService {
  if (!globalForDaily.__opcorbitDailyBriefService) {
    globalForDaily.__opcorbitDailyBriefService = new DailyBriefService();
  }
  return globalForDaily.__opcorbitDailyBriefService;
}

export function resetDailyBriefService(): DailyBriefService {
  globalForDaily.__opcorbitDailyBriefService = new DailyBriefService();
  return globalForDaily.__opcorbitDailyBriefService;
}
