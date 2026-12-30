import { sha256 } from '../approval-receipt';
import type { BatchExecutionPlan, DependencyBlockedIssue, ExecutionUnit, RedQuarantinedIssue, TriageProposal, TriagedIssue }
  from '../client-types';
import { domainsOverlap } from './conflict-domain';
import { classifyIssueRisk } from './risk-classifier';
import type { IssueRisk } from './risk-classifier';

export class PlanCycleError extends Error {
  constructor(ids: readonly string[]) {
    super(`Dependency cycle: ${ids.join(', ')}`);
    this.name = 'PlanCycleError';
  }
}

export class NoConflictInvariantError extends Error {
  constructor(left: string, right: string) {
    super(`Conflicting units in the same wave: ${left}, ${right}`);
    this.name = 'NoConflictInvariantError';
  }
}

function kahn(edges: ReadonlyMap<string, readonly string[]>): string[][] {
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const [id, dependencies] of edges) {
    const unique = new Set(dependencies);
    incoming.set(id, unique.size);
    for (const dependency of unique) {
      if (!edges.has(dependency)) throw new Error(`Unknown dependency ${dependency} for ${id}`);
      const dependents = outgoing.get(dependency) ?? [];
      dependents.push(id);
      outgoing.set(dependency, dependents);
    }
  }
  const waves: string[][] = [];
  let ready = [...incoming].filter(([, count]) => count === 0).map(([id]) => id).sort();
  let visited = 0;
  while (ready.length) {
    waves.push(ready);
    const next: string[] = [];
    for (const id of ready) {
      visited += 1;
      for (const dependent of outgoing.get(id) ?? []) {
        const count = (incoming.get(dependent) ?? 0) - 1;
        incoming.set(dependent, count);
        if (count === 0) next.push(dependent);
      }
    }
    ready = next.sort();
  }
  if (visited !== edges.size) {
    throw new PlanCycleError([...incoming].filter(([, count]) => count > 0).map(([id]) => id).sort());
  }
  return waves;
}

export function buildTopologicalWaves(units: readonly ExecutionUnit[]): string[][] {
  const byId = new Map(units.map((unit) => [unit.unitId, unit]));
  if (byId.size !== units.length) throw new Error('Duplicate execution unit ID');
  const waves = kahn(new Map(units.map((unit) => [unit.unitId, unit.dependsOnUnitIds])));
  for (const wave of waves) {
    const previous: ExecutionUnit[] = [];
    for (const id of wave) {
      const unit = byId.get(id);
      if (!unit) throw new Error(`Missing unit ${id}`);
      for (const other of previous) {
        if (unit.kind === 'SharedPrimitiveSerialUnit' || other.kind === 'SharedPrimitiveSerialUnit' ||
          domainsOverlap(unit.conflictDomains, other.conflictDomains)) {
          throw new NoConflictInvariantError(other.unitId, id);
        }
      }
      previous.push(unit);
    }
  }
  return waves;
}

function issueKey(number: number): string {
  return String(number).padStart(16, '0');
}

interface ClassifiedIssue { issue: TriagedIssue; risk: IssueRisk }

function removeBlockedIssues(eligible: readonly ClassifiedIssue[]): {
  runnable: ClassifiedIssue[]; blockedIssues: DependencyBlockedIssue[];
} {
  const runnableNumbers = new Set(eligible.map(({ issue }) => issue.number));
  const dependents = new Map<number, number[]>();
  for (const { issue } of eligible) {
    for (const dependency of issue.dependsOnIssueNumbers ?? []) {
      const numbers = dependents.get(dependency) ?? [];
      numbers.push(issue.number);
      dependents.set(dependency, numbers);
    }
  }
  const unavailable = [...dependents.keys()].filter((number) => !runnableNumbers.has(number));
  for (const dependency of unavailable) {
    for (const dependent of dependents.get(dependency) ?? []) {
      if (runnableNumbers.delete(dependent)) unavailable.push(dependent);
    }
  }
  const runnable = eligible.filter(({ issue }) => runnableNumbers.has(issue.number));
  const blockedIssues: DependencyBlockedIssue[] = eligible.filter(({ issue }) => !runnableNumbers.has(issue.number))
    .map(({ issue }) => ({
      issue, status: 'blocked_dependency',
      unavailableIssueNumbers: (issue.dependsOnIssueNumbers ?? []).filter((number) => !runnableNumbers.has(number)),
    }));
  return { runnable, blockedIssues };
}

function groupIntoUnits(eligible: readonly ClassifiedIssue[], maxBatch: number): ExecutionUnit[] {
  const byKey = new Map(eligible.map((entry) => [issueKey(entry.issue.number), entry]));
  const issueWaves = kahn(new Map([...byKey].map(([id, { issue }]) =>
    [id, (issue.dependsOnIssueNumbers ?? []).map(issueKey)])));
  const units: ExecutionUnit[] = [];
  for (const wave of issueWaves) {
    const groups = new Map<string, ClassifiedIssue[]>();
    for (const id of wave) {
      const item = byKey.get(id);
      if (!item) throw new Error(`Missing issue ${id}`);
      const groupKey = item.risk.riskTier === 'green' ? `domain:${item.risk.conflictDomains[0]}` : `issue:${id}`;
      const group = groups.get(groupKey) ?? [];
      group.push(item);
      groups.set(groupKey, group);
    }
    for (const group of groups.values()) {
      for (let index = 0; index < group.length; index += maxBatch) {
        const members = group.slice(index, index + maxBatch);
        const first = members[0];
        if (!first) continue;
        const issues = members.map(({ issue }) => issue);
        const issueNumbers = issues.map(({ number }) => number);
        const base = {
          unitId: `unit-${issueNumbers.join('-')}`, issues, issueNumbers,
          conflictDomains: first.risk.conflictDomains, dependsOnUnitIds: [],
        };
        if (first.risk.sharedPrimitive) {
          units.push({ ...base, kind: 'SharedPrimitiveSerialUnit', riskTier: 'yellow', requiresPlanApproval: true });
        } else if (first.risk.riskTier === 'yellow') {
          units.push({ ...base, kind: 'IsolatedParallelUnit', riskTier: 'yellow', requiresPlanApproval: true });
        } else {
          units.push({ ...base, kind: issues.length > 1 ? 'SameModuleBatchUnit' : 'IsolatedParallelUnit',
            riskTier: 'green', requiresPlanApproval: false });
        }
      }
    }
  }
  return units;
}

export function buildBatchExecutionPlan(proposal: TriageProposal, maxBatchIssuesPerPr = 4): BatchExecutionPlan {
  if (!Number.isInteger(maxBatchIssuesPerPr) || maxBatchIssuesPerPr < 1 || maxBatchIssuesPerPr > 4) {
    throw new RangeError('maxBatchIssuesPerPr must be an integer between 1 and 4');
  }
  const redQuarantinedQueue: RedQuarantinedIssue[] = [];
  const eligible: ClassifiedIssue[] = [];
  const issues = [...structuredClone(proposal.issues)].sort((a, b) => a.number - b.number);
  for (const issue of issues) {
    if (!issue.eligibleForPipeline) continue;
    const risk = classifyIssueRisk(issue);
    if (risk.riskTier === 'red') {
      redQuarantinedQueue.push({ issue, riskTier: 'red', reasons: risk.reasons, routedTo: 'high_spec_single_review_queue' });
    } else {
      eligible.push({ issue, risk });
    }
  }
  const { runnable, blockedIssues } = removeBlockedIssues(eligible);
  const provisional = groupIntoUnits(runnable, maxBatchIssuesPerPr);
  const byId = new Map(provisional.map((unit) => [unit.unitId, unit]));
  const byIssue = new Map(provisional.flatMap((unit) => unit.issueNumbers.map((number) => [number, unit.unitId])));
  const serial = provisional.filter((unit) => unit.kind === 'SharedPrimitiveSerialUnit');
  const edges = new Map<string, string[]>();
  for (const unit of provisional) {
    const dependencies = unit.issues.flatMap((issue) => (issue.dependsOnIssueNumbers ?? []).map((number) => {
      const id = byIssue.get(number);
      if (!id) throw new Error(`Unavailable dependency #${number}`);
      return id;
    }));
    edges.set(unit.unitId, dependencies.filter((id) => id !== unit.unitId));
  }
  const serialAncestors = new Set(serial.map(({ unitId }) => unitId));
  for (const id of serialAncestors) {
    for (const parent of edges.get(id) ?? []) serialAncestors.add(parent);
  }
  for (const [id, dependencies] of edges) {
    if (!serialAncestors.has(id)) dependencies.push(...serial.map(({ unitId }) => unitId));
  }
  const ordered: ExecutionUnit[] = [];
  for (const id of kahn(edges).flat()) {
    const unit = byId.get(id);
    const dependencies = edges.get(id);
    if (!unit || !dependencies) throw new Error(`Missing unit ${id}`);
    for (const previous of ordered) {
      if (unit.kind === 'SharedPrimitiveSerialUnit' || previous.kind === 'SharedPrimitiveSerialUnit' ||
        domainsOverlap(unit.conflictDomains, previous.conflictDomains)) {
        dependencies.push(previous.unitId);
      }
    }
    ordered.push({ ...unit, dependsOnUnitIds: [...new Set(dependencies)].sort() });
  }
  const payload = {
    proposalId: proposal.proposalId, repoSlug: proposal.repoSlug, units: ordered,
    waves: buildTopologicalWaves(ordered), redQuarantinedQueue, blockedIssues,
    requiresPlanApproval: ordered.some((unit) => unit.requiresPlanApproval),
    noConflictInvariantVerified: true as const,
  };
  const planSha256 = sha256(JSON.stringify(payload));
  return { ...payload, planSha256, planId: `plan-${planSha256}` };
}
