import { describe, expect, it } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  addRecentSearch,
  buildTodayInitialData,
  computeTodayPriorityCounts,
  filterTodayDecisions,
  markDecisionHandledByPeer,
  type TodayFilterOptions,
} from '@features/today/model';

const { decisions } = buildTodayInitialData(loadSyntheticFixtures());
const filters: TodayFilterOptions = {
  query: '',
  scope: 'all_authorized',
  statusFilter: 'all',
  botFilter: 'all',
  revoked: false,
};

describe('R4F · Today peer sync and scoped search', () => {
  it('adds the read-only note and removes the active count only on the first sync', () => {
    const targetId = 'dec_alpha_release_gate';
    const target = decisions.find((item) => item.id === targetId);
    if (!target) throw new Error('Expected synthetic pending decision');
    const before = computeTodayPriorityCounts(decisions, false);
    const first = markDecisionHandledByPeer(decisions, targetId);
    const second = markDecisionHandledByPeer(first, targetId);
    const firstItem = first.find((item) => item.id === targetId);
    const secondItem = second.find((item) => item.id === targetId);

    expect(firstItem).toEqual({
      ...target,
      handledByPeer: true,
      summary: `${target.summary}（已由同权限协作者先一步处理，当前仅保留只读记录）`,
    });
    expect(computeTodayPriorityCounts(first, false)).toEqual({
      ...before,
      pendingDecision: before.pendingDecision - 1,
      totalActive: before.totalActive - 1,
    });
    expect(computeTodayPriorityCounts(second, false)).toEqual(
      computeTodayPriorityCounts(first, false),
    );
    expect(secondItem).toEqual(firstItem);
    expect(target.handledByPeer).toBe(false);
    for (const other of decisions.filter((item) => item.id !== targetId)) {
      expect(second.find((item) => item.id === other.id)).toBe(other);
    }
  });

  it('leaves a peer-handled projection and an unknown decision untouched', () => {
    const projected = decisions.map((item) => ({
      ...item,
      handledByPeer: true,
    }));

    const snapshot = structuredClone(projected);

    expect(
      markDecisionHandledByPeer(projected, 'dec_alpha_release_gate'),
    ).toEqual(snapshot);
    expect(projected).toEqual(snapshot);
    expect(markDecisionHandledByPeer(decisions, 'unknown-decision')).toEqual(
      decisions,
    );
  });

  it.each(decisions)(
    'filters $status to active items while all can find the read-only row',
    (item) => {
      const query = '  R4F SHARED MATCH  ';
      const active = { ...item, tags: [...item.tags, 'r4f shared match'] };
      const handled = {
        ...active,
        id: `${active.id}_peer`,
        handledByPeer: true,
        tags: [...active.tags, 'peer-only tag'],
      };
      const items = [active, handled];
      const scoped = { ...filters, query, scope: item.opportunityId };

      expect(filterTodayDecisions(items, scoped)).toEqual([active, handled]);
      expect(
        filterTodayDecisions(items, { ...scoped, query: ' PEER-ONLY TAG ' }),
      ).toEqual([handled]);
      expect(
        filterTodayDecisions(items, {
          ...scoped,
          scope: item.opportunityId === 'opp_alpha_001' ? 'opp_beta_002' : 'opp_alpha_001',
        }),
      ).toEqual([]);
      expect(
        filterTodayDecisions(items, { ...scoped, botFilter: 'other-bot' }),
      ).toEqual([]);
      expect(filterTodayDecisions(items, { ...scoped, revoked: true })).toEqual([]);
      expect(
        filterTodayDecisions(items, { ...scoped, statusFilter: item.status }),
      ).toEqual([active]);
    },
  );
});

describe('R4F · Today recent searches', () => {
  it('moves an equivalent query to the front using the latest trimmed spelling', () => {
    const history = ['other', '  QUoTe Conflict  ', 'quote conflict'];
    const latest = '  qUOTE cONFLICT  ';

    expect(addRecentSearch(history, latest)).toEqual(['qUOTE cONFLICT', 'other']);
  });

  it('keeps five distinct terms in recency order after normalizing existing entries', () => {
    const history = [
      'BETA', ' beta ', '  ', 'Gamma', 'Delta', 'Epsilon', 'Zeta',
    ];

    expect(addRecentSearch(history, '  Alpha  ')).toEqual([
      'Alpha', 'BETA', 'Gamma', 'Delta', 'Epsilon',
    ]);
  });

  it('keeps internal whitespace significant as in scoped search', () => {
    expect(addRecentSearch(['Quote Conflict'], ' quote  conflict ')).toEqual([
      'quote  conflict', 'Quote Conflict',
    ]);
  });

  it('caps new searches at five and ignores empty or whitespace-only input', () => {
    const queries = ['a', 'b', 'c', 'd', 'e', 'f'];
    const history = queries.reduce(addRecentSearch, []);

    expect(history).toEqual(['f', 'e', 'd', 'c', 'b']);
    expect(addRecentSearch(history, '')).toBe(history);
    expect(addRecentSearch(history, '  \t\n ')).toBe(history);
  });
});
