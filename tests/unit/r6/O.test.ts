import { expect, it } from 'vitest';
import {
  PersonalAutomationService,
  type EvaluateScheduleTickResult,
  type QuietHoursWindow,
} from '@/orchestration/personal-automation-d3a';

const tenantId = 'tenant_synthetic';
const projectId = 'project_synthetic';
const owner = 'owner_synthetic';
const ownerScope = [tenantId, owner, [projectId]] as const;
const nowIso = '2027-01-15T00:00:00.000Z';
const tickA = '2027-01-16T08:00:00.000Z';
const tickB = '2027-01-16T08:00:00.001Z';
const expiresAt = new Date(Date.parse(nowIso) + 48 * 3600_000).toISOString();
const duplicate = 'DUPLICATE_SCHEDULE_TICK';

type Rule = 'primary' | 'sibling';
type ExpectedHalt = NonNullable<EvaluateScheduleTickResult['haltReason']> | typeof duplicate;

interface RuleConfig {
  timezone: string;
  quietHours: QuietHoursWindow;
  expiresAt: string;
  maxRuns: number;
}

const defaults: RuleConfig = {
  timezone: 'UTC',
  quietHours: { start: '22:00', end: '08:00' },
  expiresAt,
  maxRuns: 4,
};

function saveDraft(service: PersonalAutomationService, rule: Rule, config: RuleConfig) {
  service.saveDraft({
    automationId: rule,
    tenantId,
    projectId,
    ownerActorId: owner,
    title: 'Synthetic schedule',
    cadence: { kind: 'interval_minutes', intervalMinutes: 30 },
    todoTemplate: { title: 'Synthetic internal todo', checklist: ['Review'], priority: 'high' },
    nowIso,
    ...config,
  });
}

function previewAndActivate(
  service: PersonalAutomationService,
  rule: Rule,
  config: RuleConfig,
  activationTime = nowIso,
) {
  const { preview } = service.runDryRunPreview(rule, ...ownerScope, {
    nowIso: activationTime,
    maxPreviewCount: 1,
  });
  return service.activate(rule, ...ownerScope, {
    activatedBy: owner,
    ownerConfirmation: true,
    targetActionKind: 'internal_todo_only',
    expectedPreviewDigest: preview.previewDigest,
    nowIso: activationTime,
    ...config,
  });
}

function activateRule(service: PersonalAutomationService, rule: Rule, config = defaults) {
  saveDraft(service, rule, config);
  return previewAndActivate(service, rule, config);
}

function expectExecution(result: EvaluateScheduleTickResult, tick: string, runIndex: number) {
  expect(result).toMatchObject({
    executed: true,
    haltReason: null,
    todo: {
      automationId: result.automation.automationId,
      runIndex,
      actionKind: 'internal_todo_only',
      externalCalls: 0,
      modelInferences: 0,
      scheduledForUtc: tick,
      createdAt: tick,
    },
    automation: { runsExecuted: runIndex, updatedAt: tick },
  });
  expect(result.automation.createdTodos).toHaveLength(runIndex);
  expect(result.automation.createdTodos.at(-1)).toEqual(result.todo);
}

function expectHalt(result: EvaluateScheduleTickResult, reason: ExpectedHalt, runs: number) {
  expect(result).toMatchObject({
    executed: false,
    haltReason: reason,
    todo: null,
    automation: { runsExecuted: runs },
  });
  expect(result.automation.createdTodos).toHaveLength(runs);
}

it('normal control preserves distinct UTC instants, rule isolation and cap', () => {
  const service = new PersonalAutomationService();
  activateRule(service, 'primary', { ...defaults, maxRuns: 2 });
  activateRule(service, 'sibling');

  const a = service.evaluateAndExecuteTick('primary', tickA);
  expectExecution(a, tickA, 1);
  expect(a.todo).toMatchObject({ title: 'Synthetic internal todo', checklist: ['Review'], priority: 'high' });
  expectExecution(service.evaluateAndExecuteTick('primary', tickB), tickB, 2);
  expectExecution(service.evaluateAndExecuteTick('sibling', tickA), tickA, 1);
  expectHalt(service.evaluateAndExecuteTick('primary', '2027-01-16T08:01:00Z'), 'MAX_RUNS_REACHED', 2);
});

it('rejects an exact UTC replay with a fully unchanged automation', () => {
  const service = new PersonalAutomationService();
  activateRule(service, 'primary');
  const first = service.evaluateAndExecuteTick('primary', tickA);
  expectExecution(first, tickA, 1);

  const replay = service.evaluateAndExecuteTick('primary', tickA);
  expectHalt(replay, duplicate, 1);
  expect(replay.automation).toEqual(first.automation);
  expect(service.getForOwner('primary', ...ownerScope)).toEqual(first.automation);
  expectExecution(service.evaluateAndExecuteTick('primary', tickB), tickB, 2);
});

it('rejects equivalent offsets in both directions after an intervening tick', () => {
  const service = new PersonalAutomationService();
  activateRule(service, 'primary');
  const positiveOffset = '2027-01-16T13:45:00+05:45';
  expectExecution(service.evaluateAndExecuteTick('primary', positiveOffset), positiveOffset, 1);
  const second = service.evaluateAndExecuteTick('primary', tickB);
  expectExecution(second, tickB, 2);

  for (const replay of [tickA, '2027-01-16T04:30:00.000-03:30']) {
    const result = service.evaluateAndExecuteTick('primary', replay);
    expectHalt(result, duplicate, 2);
    expect(result.automation).toEqual(second.automation);
  }
});

it('identifies a replay even when the original tick used the last run', () => {
  const service = new PersonalAutomationService();
  activateRule(service, 'primary', { ...defaults, maxRuns: 1 });
  const first = service.evaluateAndExecuteTick('primary', tickA);
  expectExecution(first, tickA, 1);

  const replay = service.evaluateAndExecuteTick('primary', tickA);
  expectHalt(replay, duplicate, 1);
  expect(replay.automation).toEqual(first.automation);
  expectHalt(service.evaluateAndExecuteTick('primary', tickB), 'MAX_RUNS_REACHED', 1);
});

it('accepts both distinct UTC instants of a repeated DST wall time', () => {
  const service = new PersonalAutomationService();
  activateRule(service, 'primary', {
    ...defaults,
    timezone: 'America/New_York',
    quietHours: { start: '22:00', end: '01:00' },
    expiresAt: new Date(
      Date.parse('2027-11-07T01:30:00-05:00') + 17.5 * 3600_000,
    ).toISOString(),
  });
  const early = '2027-11-07T01:30:00-04:00';
  const late = '2027-11-07T01:30:00-05:00';
  const first = service.evaluateAndExecuteTick('primary', early);
  const second = service.evaluateAndExecuteTick('primary', late);
  expectExecution(first, early, 1);
  expectExecution(second, late, 2);
  expect(first.todo?.localWallClock).toBe('2027-11-07 01:30');
  expect(second.todo?.localWallClock).toBe(first.todo?.localWallClock);
});

it('normal control preserves draft, previewed, quiet, expired and paused guards', () => {
  const service = new PersonalAutomationService();
  saveDraft(service, 'sibling', defaults);
  expectHalt(service.evaluateAndExecuteTick('sibling', tickA), 'DRAFT_NEVER_EXECUTES', 0);
  service.runDryRunPreview('sibling', ...ownerScope, { nowIso, maxPreviewCount: 1 });
  expectHalt(service.evaluateAndExecuteTick('sibling', tickA), 'AUTOMATION_NOT_ACTIVE', 0);

  activateRule(service, 'primary', { ...defaults, maxRuns: 1 });
  for (const quiet of ['2027-01-15T22:00:00Z', '2027-01-16T03:45:00+05:45']) {
    expectHalt(service.evaluateAndExecuteTick('primary', quiet), 'SKIPPED_QUIET_HOURS', 0);
  }
  expectExecution(service.evaluateAndExecuteTick('primary', tickA), tickA, 1);
  expectHalt(service.evaluateAndExecuteTick('primary', expiresAt), 'AUTOMATION_EXPIRED', 1);
  service.pause('primary', ...ownerScope, { pausedBy: owner, nowIso: tickB });
  expectHalt(service.evaluateAndExecuteTick('primary', tickA), 'AUTOMATION_PAUSED', 1);
});

it('remembers successful ticks when the same rule is previewed and activated again', () => {
  const service = new PersonalAutomationService();
  activateRule(service, 'primary');
  expectExecution(service.evaluateAndExecuteTick('primary', tickA), tickA, 1);
  service.pause('primary', ...ownerScope, { pausedBy: owner, nowIso: tickB });
  const reactivated = previewAndActivate(service, 'primary', defaults, tickB);

  const replay = service.evaluateAndExecuteTick('primary', tickA);
  expectHalt(replay, duplicate, 1);
  expect(replay.automation).toEqual(reactivated);
  const nextTick = '2027-01-16T08:01:00.000Z';
  expectExecution(service.evaluateAndExecuteTick('primary', nextTick), nextTick, 2);
});

type OpenSlot = 'a' | 'b' | 'c' | 'd' | 'e';
type Slot = OpenSlot | 'quiet' | 'expiry';
type Step = readonly [Rule, Slot, 'replay'?] | 'pause';

const a = ['primary', 'a'] as const;
const b = ['primary', 'b'] as const;
const c = ['primary', 'c'] as const;
const d = ['primary', 'd'] as const;
const e = ['primary', 'e'] as const;
const replayA = ['primary', 'a', 'replay'] as const;
const replayB = ['primary', 'b', 'replay'] as const;
const quiet = ['primary', 'quiet'] as const;
const expiry = ['primary', 'expiry'] as const;

const histories = [
  [a, replayA, b, c, d, e],
  [a, b, replayA, c, d, e],
  [b, a, replayB, d, c, e],
  [a, quiet, replayA, b, c, d, e, quiet],
  [a, expiry, replayA, b, c, d, e],
  [quiet, ['primary', 'quiet', 'replay'], a, replayA, b, c, d, e],
  [a, ['sibling', 'a'], b, ['sibling', 'b'], replayA, ['sibling', 'a', 'replay'], c, d, e],
  [a, b, c, d, e, replayA, 'pause', replayA, expiry, ['sibling', 'a']],
] as const satisfies readonly (readonly Step[])[];

const clocks = [
  {
    timezone: 'UTC',
    quietHours: { start: '22:00', end: '08:00' },
    open: '2027-01-16T08:00:00.000Z',
    quiet: '2027-01-15T22:00:00.000Z',
  },
  {
    timezone: 'Asia/Kathmandu',
    quietHours: { start: '12:00', end: '13:00' },
    open: '2027-01-16T03:30:00.000Z',
    quiet: '2027-01-16T06:15:00.000Z',
  },
  {
    timezone: 'America/St_Johns',
    quietHours: { start: '07:00', end: '09:00' },
    open: '2027-01-16T12:30:00.000Z',
    quiet: '2027-01-16T10:30:00.000Z',
  },
  {
    timezone: 'Pacific/Chatham',
    quietHours: { start: '23:30', end: '07:45' },
    open: '2027-01-15T18:15:00.000Z',
    quiet: '2027-01-15T11:00:00.000Z',
  },
] as const;

function addMs(utc: string, milliseconds: number) {
  return new Date(Date.parse(utc) + milliseconds).toISOString();
}

function checkScenario(
  history: readonly Step[],
  config: RuleConfig,
  times: Readonly<Record<Slot, string>>,
  replayFormat: 'identical' | 'offset',
) {
  const service = new PersonalAutomationService();
  activateRule(service, 'primary', config);
  if (history.some(step => step !== 'pause' && step[0] === 'sibling')) {
    activateRule(service, 'sibling', config);
  }

  // The oracle uses preclassified slots and each rule's accepted slot sequence.
  const accepted: Record<Rule, Slot[]> = { primary: [], sibling: [] };
  let paused = false;
  for (const step of history) {
    if (step === 'pause') {
      service.pause('primary', ...ownerScope, { pausedBy: owner, nowIso: config.expiresAt });
      paused = true;
      continue;
    }
    const [rule, slot, representation] = step;
    const scheduled = times[slot];
    const tick = representation === 'replay' && replayFormat === 'offset'
      ? addMs(scheduled, 345 * 60_000).replace(/Z$/, '+05:45')
      : scheduled;

    const slots = accepted[rule];
    const reason = rule === 'primary' && paused ? 'AUTOMATION_PAUSED'
      : slot === 'expiry' ? 'AUTOMATION_EXPIRED'
      : slots.includes(slot) ? duplicate
      : slots.length === config.maxRuns ? 'MAX_RUNS_REACHED'
      : slot === 'quiet' ? 'SKIPPED_QUIET_HOURS'
      : null;

    const result = service.evaluateAndExecuteTick(rule, tick);
    if (reason === null) {
      slots.push(slot);
      expectExecution(result, tick, slots.length);
    } else {
      expectHalt(result, reason, slots.length);
    }
    expect(result.automation.createdTodos.map(todo => Date.parse(todo.scheduledForUtc)))
      .toEqual(slots.map(acceptedSlot => Date.parse(times[acceptedSlot])));
    expect(result.automation.auditTrail.filter(entry => entry.eventType === 'tick_executed_internal_todo'))
      .toHaveLength(slots.length);
  }
}

it('checks at least 1024 distinct deterministic business scenarios against an independent oracle', () => {
  const seen = new Set<string>();
  for (const history of histories) {
    for (const clock of clocks) {
      for (const maxRuns of [1, 2, 3, 4]) {
        for (const spacingMs of [1, 1_000, 60_000, 1_800_000]) {
          for (const replayFormat of ['identical', 'offset'] as const) {
            const { timezone, quietHours, open, quiet: quietAt } = clock;
            const config = { timezone, quietHours, expiresAt, maxRuns };
            const times = {
              a: open,
              b: addMs(open, spacingMs),
              c: addMs(open, 2 * spacingMs),
              d: addMs(open, 3 * spacingMs),
              e: addMs(open, 4 * spacingMs),
              quiet: quietAt,
              expiry: expiresAt,
            };
            const semanticCase = JSON.stringify([history, config, times, replayFormat]);
            expect(seen.has(semanticCase), semanticCase).toBe(false);
            seen.add(semanticCase);
            checkScenario(history, config, times, replayFormat);
          }
        }
      }
    }
  }
  expect(seen.size).toBeGreaterThanOrEqual(1024);
  console.log(`R6O_CASES=${seen.size}`);
}, 30_000);
