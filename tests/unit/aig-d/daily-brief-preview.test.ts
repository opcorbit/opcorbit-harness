import { describe, expect, it } from 'vitest';
import {
  formatBusinessDate,
  INITIAL_BRIEF_DAY,
  nextBusinessDate,
  projectCarryover,
  updateBriefDays,
  type BriefAction,
  type BriefDay,
} from '@features/today/dailyBriefPreview';

const BUSINESS_DATE = '2028-02-29';

function apply(actions: BriefAction[], date = BUSINESS_DATE): BriefDay {
  let days: ReadonlyMap<string, BriefDay> = new Map();
  for (const action of actions) {
    days = updateBriefDays(days, date, action);
  }
  return days.get(date) ?? INITIAL_BRIEF_DAY;
}

describe('US-142 daily brief preview', () => {
  it.each([
    ['2026-04-30', '2026-05-01'],
    ['2026-12-31', '2027-01-01'],
    ['2027-02-28', '2027-03-01'],
    ['2028-02-28', '2028-02-29'],
    ['2028-02-29', '2028-03-01'],
    ['2026-03-08', '2026-03-09'],
    ['2027-02-29', null],
  ])('calculates the calendar day after %s as %s', (date, expected) => {
    expect(nextBusinessDate(date)).toBe(expected);
  });

  it('uses the supplied timezone for the default preview business date', () => {
    const now = new Date('2026-12-31T17:00:00.000Z');
    expect(formatBusinessDate(now, 'Asia/Shanghai')).toBe('2027-01-01');
    expect(formatBusinessDate(now, 'America/Los_Angeles')).toBe('2026-12-31');
  });

  it('keeps morning decisions and never adds item decisions by generating the evening report', () => {
    const morning = apply([
      { type: 'prioritize', itemId: 'release-gate' },
      { type: 'defer', itemId: 'opp-alpha-evidence' },
    ]);
    const days = new Map([[BUSINESS_DATE, morning]]);
    const generated = updateBriefDays(days, BUSINESS_DATE, { type: 'generate_evening' }).get(BUSINESS_DATE)!;

    expect(generated.morningDecisions).toBe(morning.morningDecisions);
    expect(generated.morningDecisions).toEqual({
      'release-gate': { status: 'prioritized' },
      'opp-alpha-evidence': { status: 'deferred', until: '2028-03-01' },
    });
    expect(generated.eveningDecisions).toEqual({});
    expect(projectCarryover(morning, BUSINESS_DATE)).toEqual([]);
    expect(projectCarryover(generated, BUSINESS_DATE).map(({ item }) => item.itemId))
      .toEqual(['opp-alpha-evidence', 'cost-reconcile', 'release-gate', 'adhoc-alert']);
  });

  it('preserves newer manual decisions while deriving a unique list from the incomplete items', () => {
    const day = apply([
      { type: 'defer', itemId: 'release-gate' },
      { type: 'generate_evening' },
      { type: 'sign_off', itemId: 'release-gate' },
      { type: 'defer', itemId: 'opp-alpha-evidence' },
      { type: 'await_evidence', itemId: 'cost-reconcile', owner: '周会计' },
      { type: 'await_evidence', itemId: 'cost-reconcile', owner: '  林会计  ' },
      { type: 'generate_evening' },
      { type: 'generate_evening' },
    ]);

    expect(day.morningDecisions['release-gate']).toEqual({ status: 'deferred', until: '2028-03-01' });
    expect(day.eveningDecisions['release-gate']).toEqual({ status: 'signed_off' });
    expect(day.eveningDecisions['cost-reconcile']).toEqual({ status: 'awaiting_evidence', owner: '林会计' });
    expect(projectCarryover(day, BUSINESS_DATE)).toMatchObject([
      {
        item: { itemId: 'opp-alpha-evidence', deepLinkHref: '/opportunities/opp_alpha_001' },
        date: '2028-03-01',
        owner: '张总',
        status: '已延期至 2028-03-01',
      },
      {
        item: { itemId: 'cost-reconcile', deepLinkHref: '/usage' },
        date: '2028-03-01',
        owner: '林会计',
        status: '待补证（负责人：林会计）',
      },
      {
        item: { itemId: 'adhoc-alert', deepLinkHref: '/inbox' },
        date: '2028-03-01',
        owner: '值守负责人',
        status: '未决告警',
      },
    ]);
  });

  it('rejects unreconciled cost sign-off, alert decisions and blank evidence owners', () => {
    const day = apply([
      { type: 'sign_off', itemId: 'release-gate' },
      { type: 'generate_evening' },
      { type: 'sign_off', itemId: 'cost-reconcile' },
      { type: 'defer', itemId: 'adhoc-alert' },
      { type: 'await_evidence', itemId: 'opp-alpha-evidence', owner: ' \t\n ' },
    ]);

    expect(day.eveningDecisions).toEqual({});
    expect(projectCarryover(day, BUSINESS_DATE).map(({ item, status }) => [item.itemId, status]))
      .toContainEqual(['cost-reconcile', '夜报待确认']);
    expect(projectCarryover(day, BUSINESS_DATE).filter(({ item }) => item.itemId === 'adhoc-alert'))
      .toHaveLength(1);
  });

  it('uses the latest decision fields and drops a previous evidence owner after a manual deferral', () => {
    const day = apply([
      { type: 'generate_evening' },
      { type: 'await_evidence', itemId: 'opp-alpha-evidence', owner: '新经办人' },
      { type: 'defer', itemId: 'opp-alpha-evidence' },
    ]);

    expect(day.eveningDecisions['opp-alpha-evidence']).toEqual({ status: 'deferred', until: '2028-03-01' });
    expect(projectCarryover(day, BUSINESS_DATE)[0]).toMatchObject({
      owner: '张总',
      date: '2028-03-01',
      status: '已延期至 2028-03-01',
    });
  });

  it('keeps independent decisions, calendar and task previews on each business date', () => {
    const firstDate = '2027-12-31';
    const secondDate = '2028-01-01';
    const firstMorning = updateBriefDays(new Map(), firstDate, { type: 'sync_calendar' });
    const firstSignal = updateBriefDays(firstMorning, firstDate, { type: 'convert_signal' });
    const firstEvening = updateBriefDays(firstSignal, firstDate, { type: 'generate_evening' });
    const signed = updateBriefDays(firstEvening, firstDate, { type: 'sign_off', itemId: 'release-gate' });
    const both = updateBriefDays(signed, secondDate, { type: 'defer', itemId: 'release-gate' });

    expect(both.get(firstDate)).toBe(signed.get(firstDate));
    expect(both.get(firstDate)).toMatchObject({
      calendarSynced: true,
      signalConverted: true,
      eveningGenerated: true,
      eveningDecisions: { 'release-gate': { status: 'signed_off' } },
    });
    expect(both.get(secondDate)).toMatchObject({
      calendarSynced: false,
      signalConverted: false,
      eveningGenerated: false,
      morningDecisions: { 'release-gate': { status: 'deferred', until: '2028-01-02' } },
      eveningDecisions: {},
    });
  });
});
