import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  TodayWorkspace,
  addRecentSearch,
  buildTodayInitialData,
  clearRecentSearches,
  computeTodayPriorityCounts,
  filterTodayDecisions,
  markDecisionHandledByPeer,
} from '@features/today';

describe('W1-S5 · X4 Today Workspace (US-002, US-003, US-070)', () => {
  const fixtures = loadSyntheticFixtures();
  const initial = buildTodayInitialData(fixtures);

  it('hydrates strictly authorized synthetic decisions without leaking hidden dependents', () => {
    expect(initial.authorizedOpportunityIds).toEqual([
      'opp_alpha_001',
      'opp_beta_002',
    ]);
    expect(initial.decisions.length).toBeGreaterThanOrEqual(3);

    const serialized = JSON.stringify(initial);
    expect(serialized).not.toContain('rel_alpha_hidden_002');
    expect(serialized).not.toContain('art_alpha_hidden_002');
    expect(serialized).not.toContain('opp_forbidden_999');

    const labels = new Set(initial.decisions.map((d) => d.statusLabel));
    expect(labels).toEqual(new Set(['待拍板', '待补证', '已收紧']));
  });

  it('filters by scope and keyword without leaking unauthorized opportunity IDs (US-003 / G05)', () => {
    const alphaOnly = filterTodayDecisions(initial.decisions, {
      query: '',
      scope: 'opp_alpha_001',
      statusFilter: 'all',
      botFilter: 'all',
      revoked: false,
    });
    expect(alphaOnly.length).toBeGreaterThan(0);
    expect(alphaOnly.every((d) => d.opportunityId === 'opp_alpha_001')).toBe(
      true,
    );

    const betaOnly = filterTodayDecisions(initial.decisions, {
      query: '',
      scope: 'opp_beta_002',
      statusFilter: 'all',
      botFilter: 'all',
      revoked: false,
    });
    expect(betaOnly.length).toBeGreaterThan(0);
    expect(betaOnly.every((d) => d.opportunityId === 'opp_beta_002')).toBe(true);

    const forbiddenSearch = filterTodayDecisions(initial.decisions, {
      query: 'opp_forbidden_999',
      scope: 'all_authorized',
      statusFilter: 'all',
      botFilter: 'all',
      revoked: false,
    });
    expect(forbiddenSearch).toEqual([]);
  });

  it('immediately clears visible queue and priority counts on revocation', () => {
    const activeCounts = computeTodayPriorityCounts(initial.decisions, false);
    expect(activeCounts.totalActive).toBe(3);

    const revokedList = filterTodayDecisions(initial.decisions, {
      query: '',
      scope: 'all_authorized',
      statusFilter: 'all',
      botFilter: 'all',
      revoked: true,
    });
    expect(revokedList).toEqual([]);

    const revokedCounts = computeTodayPriorityCounts(initial.decisions, true);
    expect(revokedCounts).toEqual({
      pendingDecision: 0,
      needsEvidence: 0,
      tightened: 0,
      totalActive: 0,
    });
  });

  it('refreshes counts when a peer handles a pending decision first (US-002) and supports clearing recent searches (US-003)', () => {
    const before = computeTodayPriorityCounts(initial.decisions, false);
    const updated = markDecisionHandledByPeer(
      initial.decisions,
      'dec_alpha_release_gate',
    );
    const after = computeTodayPriorityCounts(updated, false);

    expect(after.pendingDecision).toBe(before.pendingDecision - 1);
    expect(after.totalActive).toBe(before.totalActive - 1);

    const recents = addRecentSearch(['报价冲突'], '买单人签字');
    expect(recents[0]).toBe('买单人签字');
    expect(clearRecentSearches()).toEqual([]);
  });

  it('marks morning and evening briefs as strictly manual-only with zero auto-dispatch (US-070)', () => {
    expect(initial.briefs.morning.manualOnly).toBe(true);
    expect(initial.briefs.morning.autoDispatchEnabled).toBe(false);
    expect(initial.briefs.evening.manualOnly).toBe(true);
    expect(initial.briefs.evening.autoDispatchEnabled).toBe(false);
  });

  it('renders TodayWorkspace SSR markup with required data-testids and manual-only brief label', () => {
    const html = renderToStaticMarkup(
      createElement(TodayWorkspace, { initialData: initial }),
    );
    expect(html).toContain('data-testid="today-workspace"');
    expect(html).toContain('data-testid="today-priority-strip"');
    expect(html).toContain('data-testid="today-search-input"');
    expect(html).toContain('data-testid="today-scope-select"');
    expect(html).toContain('data-testid="today-decisions-queue"');
    expect(html).toContain('data-testid="manual-brief-label"');
    expect(html).toContain('零自动派发');
    expect(html).not.toContain('rel_alpha_hidden_002');
  });
});
