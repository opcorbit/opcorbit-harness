import { describe, expect, it } from 'vitest';
import {
  parseCodexUsageOutput,
  parseGrokUsageOutput,
} from '../src/quota-collectors.ts';

const collectedAt = new Date('2026-12-28T12:00:00.000Z');
const resetAt = '2026-12-28T16:00:00.000Z';
const parsers = [
  { provider: 'codex', parse: parseCodexUsageOutput },
  { provider: 'grok', parse: parseGrokUsageOutput },
] as const;

const durationMs = { '5h': 18_000_000, daily: 86_400_000, weekly: 604_800_000 };
type Window = keyof typeof durationMs;
type Provider = (typeof parsers)[number]['provider'];

function reading(
  provider: Provider,
  window: Window,
  usedPercent: number,
  remainingPercent: number,
) {
  return {
    bucketId: `${provider}-${window}`,
    providerFamily: provider,
    sourceCli: provider,
    window,
    usedPercent,
    remainingPercent,
    windowDurationMs: durationMs[window],
    collectedAt: collectedAt.toISOString(),
  };
}

describe.each(parsers)('R8L $provider', ({ provider, parse }) => {
  it('baseline control preserves single percentages, CRLF windows and reset metadata', () => {
    const lines = [
      '5h limit: 42.25% used (resets 2026-12-28T16:00:00Z)',
      'weekly remaining: 70%',
      '24h limit: 13%',
    ];
    expect(parse(lines.join('\r\n'), collectedAt)).toEqual({
      buckets: [
        { ...reading(provider, '5h', 42.25, 57.75), label: lines[0], resetAt },
        { ...reading(provider, 'weekly', 30, 70), label: lines[1], resetAt: null },
        { ...reading(provider, 'daily', 13, 87), label: lines[2], resetAt: null },
      ],
      unsupportedReason: null,
    });
    expect(parse('quota left: 100%', collectedAt)).toEqual({
      buckets: [
        {
          ...reading(provider, '5h', 0, 100),
          label: 'quota left: 100%',
          resetAt: null,
        },
      ],
      unsupportedReason: null,
    });
  });

  it('baseline control preserves named and list JSON shapes and explicit unsupported responses', () => {
    const named = JSON.stringify({
      rate_limits: {
        primary: { used_percent: 95, window_minutes: 299, resets_at: resetAt },
        secondary: { remaining_fraction: 0.08 },
      },
    });
    expect(parse(named, collectedAt)).toEqual({
      buckets: [
        {
          ...reading(provider, '5h', 95, 5),
          label: `${provider} 5h`,
          windowDurationMs: 17_940_000,
          resetAt,
        },
        { ...reading(provider, 'weekly', 92, 8), label: `${provider} weekly`, resetAt: null },
      ],
      unsupportedReason: null,
    });
    const list = JSON.stringify({ windows: [{ window: 'daily', name: 'Daily', used: 2, limit: 5 }] });
    expect(parse(list, collectedAt)).toEqual({
      buckets: [{ ...reading(provider, 'daily', 40, 60), label: 'Daily', resetAt: null }],
      unsupportedReason: null,
    });
    const unsupported = 'Run /usage inside the app';
    expect(parse(unsupported, collectedAt)).toEqual({ buckets: [], unsupportedReason: unsupported });
  });

  it('regression preserves 95 and 92 used on mixed-metric rows', () => {
    const short = '5h limit: 95% used, 5% remaining';
    const long = 'weekly: 92% used / 8% left';
    expect(parse([short, long].join('\n'), collectedAt)).toEqual({
      buckets: [
        { ...reading(provider, '5h', 95, 5), label: short, resetAt: null },
        { ...reading(provider, 'weekly', 92, 8), label: long, resetAt: null },
      ],
      unsupportedReason: null,
    });
  });

  const validRows = [
    { row: 'primary: 5% remaining / 95% used', window: '5h', used: 95, remaining: 5 },
    { row: 'secondary: left = 8%; used: 92%', window: 'weekly', used: 92, remaining: 8 },
    { row: '24h: used 88.75% remaining 11.25%', window: 'daily', used: 88.75, remaining: 11.25 },
    { row: '5h: left 5% used 95%', window: '5h', used: 95, remaining: 5 },
    { row: '5-hour: 95.2% used 4.8% remaining', window: '5h', used: 95.2, remaining: 4.8 },
    { row: 'weekly: used: 99% / 1% LEFT', window: 'weekly', used: 99, remaining: 1 },
    { row: 'daily: 0% left | used = 100%', window: 'daily', used: 100, remaining: 0 },
    { row: 'daily: 0.1% used (99.9% remaining)', window: 'daily', used: 0.1, remaining: 99.9 },
    { row: '5h: 90% used (remaining quota resets soon)', window: '5h', used: 90, remaining: 10 },
    { row: 'weekly: 60% leftover capacity in note', window: 'weekly', used: 60, remaining: 40 },
    { row: 'daily: 100% REMAINING; 0% USED', window: 'daily', used: 0, remaining: 100 },
  ] as const;

  it.each(validRows)('regression binds nearby cues in $row', ({ row, window, used, remaining }) => {
    expect(parse(row, collectedAt)).toEqual({
      buckets: [{ ...reading(provider, window, used, remaining), label: row, resetAt: null }],
      unsupportedReason: null,
    });
  });

  it.each([
    '5h limit: 95% used, 20% remaining',
    'weekly: 8% left / 83% used',
    'daily: 92% used / 8% used',
    '5h: 98% remaining / 2% remaining',
    '5h: 95% / 5% remaining',
    'weekly: 92% / 8%',
    '5h: used 90% remaining 10% used',
    '5h: used: 95% remaining, 5% used',
    'daily: 101% used / -1% left',
    'daily: 110% used / 0% left',
    '5h: 95% used / 5% left / 70% other',
    'daily: 92.01% used / 8% remaining',
  ])('regression omits contradictory or unresolved row %s', (row) => {
    expect(parse(row, collectedAt)).toEqual({
      buckets: [],
      unsupportedReason: `Unable to parse ${provider} usage output into quota buckets`,
    });
  });

  it('regression allows valid sibling windows and a subsequent valid row of the same window', () => {
    const short = '5h: 96% used, 4% remaining';
    const long = 'weekly: 8% left';
    const rows = [
      '5h: 96% used, 17% remaining',
      short,
      long,
      'weekly: 3% left, 70% used',
      'daily: 86% used, 70% left',
    ];
    expect(parse(rows.join('\n'), collectedAt)).toEqual({
      buckets: [
        { ...reading(provider, '5h', 96, 4), label: short, resetAt: null },
        { ...reading(provider, 'weekly', 92, 8), label: long, resetAt: null },
      ],
      unsupportedReason: null,
    });
  });
});

it('R8L generated regression compares both parsers to independent semantic expectations', () => {
  const semanticCases = new Set<string>();
  const inputs = new Set<string>();
  const samples: string[] = [];
  let failedParses = 0;
  let count = 0;

  const windows = [
    { window: '5h', label: '5h limit' },
    { window: 'weekly', label: 'weekly' },
    { window: 'daily', label: '24h' },
  ] as const;

  for (const { window, label } of windows) {
    for (let used = 2; used <= 97; used++) {
      const remaining = 100 - used;
      const variants = [
        { other: remaining, role: 'remaining', accepted: true },
        { other: remaining - 1, role: 'remaining', accepted: false },
        { other: remaining + 1, role: 'remaining', accepted: false },
        { other: remaining, role: 'used', accepted: false },
      ] as const;

      for (const { other, role, accepted } of variants) {
        // The key excludes provider and formatting. It records the actual quota facts.
        semanticCases.add(JSON.stringify([window, used, other, role]));
        const cue = role === 'remaining' && used % 2 === 0 ? 'left' : role;
        const forms = [
          `${used}% used, ${other}% ${cue}`,
          `${cue}: ${other}% / used: ${used}%`,
          `used = ${used}% | ${other}% ${cue}`,
          `${other}% ${cue} ; ${used}% used`,
        ];
        const raw = `${label}: ${forms[used % forms.length]}`;
        inputs.add(raw);
        count++;

        for (const { provider, parse } of parsers) {
          const { buckets, unsupportedReason } = parse(raw, collectedAt);
          const expected = accepted ? [window, used, remaining] : [];
          const actual = buckets.flatMap((bucket) => [
            bucket.window,
            bucket.usedPercent,
            bucket.remainingPercent,
          ]);
          const expectedReason = accepted
            ? null
            : `Unable to parse ${provider} usage output into quota buckets`;
          if (JSON.stringify(actual) !== JSON.stringify(expected) || unsupportedReason !== expectedReason) {
            failedParses++;
            if (samples.length < 6) {
              samples.push(`${provider} ${raw} → ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);
            }
          }
        }
      }
    }
  }

  console.log(`R8L_CASES=${count}`);
  expect(count).toBeGreaterThanOrEqual(1024);
  expect(semanticCases.size).toBe(count);
  expect(inputs.size).toBe(count);
  expect(failedParses, samples.join('\n')).toBe(0);
});
