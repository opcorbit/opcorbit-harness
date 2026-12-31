import { describe, expect, it } from 'vitest';
import catalog from '../../app/cockpit/stories/catalog.json';
import spec from '../../docs/feature-list.json';

describe('Unified workspace review catalog', () => {
  it('keeps every original story ID, title, group and mainline acceptance target', () => {
    const source = [
      ...spec.mainnetStories,
      ...Object.entries(spec.nonMainnetScope.groups).flatMap(([group, rows]) =>
        rows.map((row) => ({ ...row, group })),
      ),
    ].sort((a, b) => a.id.localeCompare(b.id));
    expect(source).toHaveLength(164);
    expect(catalog.map(({ id, title, group }) => ({ id, title, group }))).toEqual(
      source.map(({ id, title, group }) => ({ id, title, group })),
    );
    expect(new Set(catalog.map((s) => s.id)).size).toBe(164);
    expect(catalog.filter((s) => ['主体', '交接', '日常'].includes(s.group))).toHaveLength(102);
    for (const row of spec.mainnetStories)
      expect(catalog.find((s) => s.id === row.id)?.expected).toBe(row.acceptanceCriteria.expectedOutcome);
  });
  it('pairs every launch target with a standalone two-path rehearsal', () => {
    expect(new Set(catalog.map((s) => s.sample)).size).toBe(164);
    for (const s of catalog) {
      expect(s.area).toBeGreaterThanOrEqual(0);
      expect(s.area).toBeLessThan(13);
      expect(['module', 'partial', 'prototype']).toContain(s.status);
      expect([s.boundary, s.entry, s.expected, s.tool].every(Boolean)).toBe(true);
      expect(new Set(s.choices.map((c) => c.label)).size).toBe(2);
      expect(new Set(s.choices.map((c) => c.result)).size).toBe(2);
      if (s.status === 'prototype') expect(['host', 'devices']).toContain(s.tool);
    }
  });
});

import { journeys, nativeActions, getStory, destination } from '../../app/cockpit/stories/workflows';
import { recentConversations } from '../../app/cockpit/wb30/scope';

it('routes every requirement through its native interaction or a task on the right surface', () => {
  const covered = new Set(Object.values(nativeActions).flat() as number[]);
  for (const journey of Object.values(journeys)) {
    expect(journey.steps.length).toBeGreaterThan(0);
    for (const [label, ...ids] of journey.steps) {
      expect(label).not.toMatch(/US-|全部功能|故事/);
      expect(new Set(ids.map((n) => getStory(n).tool)).size).toBe(1);
      for (const n of ids) {
        expect(destination(n)).toBeDefined();
        covered.add(n);
      }
    }
  }
  expect([...covered].sort((a, b) => a - b)).toEqual(catalog.map((s) => Number(s.id.slice(3))));
});

it('keeps personal space conversations strictly isolated from project scopes in recentConversations', () => {
  const groups = recentConversations('wb30-opcorbit', [
    {
      conversationId: 'conv-personal',
      botId: 'bot_researcher',
      title: '个人调研草稿',
      updatedAt: '2026-12-31T08:00:00.000Z',
      space: { kind: 'personal' },
    },
    {
      conversationId: 'conv-project',
      botId: 'bot_researcher',
      title: '首批试用方案',
      updatedAt: '2026-12-31T07:00:00.000Z',
      space: { kind: 'project', projectId: 'wb30-opcorbit' },
    },
    {
      conversationId: 'conv-buycn',
      botId: 'bot_researcher',
      title: '渠道调研报告',
      updatedAt: '2026-12-31T06:00:00.000Z',
      space: { kind: 'project', projectId: 'wb30-buycn' },
    },
  ]);
  const items = groups.flatMap((g) => g.items);
  expect(items.find((i) => i.id === 'conv-personal')?.scope).toEqual({
    botId: 'bot_researcher',
    conversationId: 'conv-personal',
  });
  expect(items.find((i) => i.id === 'conv-project')?.scope).toEqual({
    projectId: 'wb30-opcorbit',
    botId: 'bot_researcher',
    conversationId: 'conv-project',
  });
  expect(items.find((i) => i.id === 'conv-buycn')?.scope).toEqual({
    projectId: 'wb30-buycn',
    botId: 'bot_researcher',
    conversationId: 'conv-buycn',
  });
});
