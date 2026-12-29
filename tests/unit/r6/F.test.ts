import { describe, expect, it } from 'vitest';

import {
  ScopedCacheStore,
  type CacheScope,
} from '../../../apps/mobile/src/runtime/scoped-cache';

type Entry = { scope: CacheScope; key: string };
type EntryName = 'primary' | 'peer' | 'sibling' | 'neighbor' | 'otherTenant' | 'vacant';
type Value = string | number | boolean | null | undefined;
type Operation =
  | readonly ['read', EntryName]
  | readonly ['write', EntryName, Value]
  | readonly ['invalidate', EntryName]
  | readonly ['revoke', string?];

function entry(tenantId: string, opportunityId: string, key: string): Entry {
  return { scope: { tenantId, opportunityId }, key };
}

const keyPairs = [
  [
    'opportunity/item boundary',
    entry('tenant', 'opp1', 'sub::draft'),
    entry('tenant', 'opp1::sub', 'draft'),
  ],
  [
    'tenant/opportunity boundary',
    entry('tenant', 'sub::opp1', 'draft'),
    entry('tenant::sub', 'opp1', 'draft'),
  ],
  [
    'all three boundaries',
    entry('租户::北', '机会', '子::草稿'),
    entry('租户', '北::机会::子', '草稿'),
  ],
  [
    'opportunity prefix',
    entry('tenant', 'opp1', 'draft'),
    entry('tenant', 'opp10', 'draft'),
  ],
  [
    'tenant prefix with whitespace and emoji',
    entry(' 租户 🧪 ', ' 阶段 ', '草稿 '),
    entry(' 租户 🧪 ::分部', ' 阶段 ', '草稿 '),
  ],
  [
    'whitespace-only components',
    entry(' ', '  ', '\t'),
    entry(' ', '  \t', '\t'),
  ],
  [
    'Unicode normalization',
    entry('租户', 'Café', '草稿'),
    entry('租户', 'Cafe\u0301', '草稿'),
  ],
  [
    'quotes, escapes and control characters',
    entry('"\u0000', '\\::', '草稿\n'),
    entry('"\u0000', '\\:', ':草稿\n'),
  ],
] as const;

const writeOrders = [
  ['primary', 'peer', 'sibling', 'neighbor', 'otherTenant'],
  ['peer', 'otherTenant', 'primary', 'neighbor', 'sibling'],
  ['sibling', 'primary', 'neighbor', 'otherTenant', 'peer'],
  ['otherTenant', 'neighbor', 'sibling', 'peer', 'primary'],
] as const satisfies readonly (readonly EntryName[])[];

const overwritePlans = [
  [['write', 'primary', 0], ['read', 'peer'], ['write', 'primary', false]],
  [['write', 'peer', undefined], ['read', 'primary'], ['write', 'sibling', null]],
  [['write', 'sibling', 'reviewed'], ['read', 'neighbor'], ['write', 'otherTenant', false]],
  [['write', 'neighbor', 'revised'], ['read', 'peer'], ['write', 'peer', 'approved']],
] as const satisfies readonly (readonly Operation[])[];

const localPlans = [
  [['invalidate', 'primary'], ['read', 'peer'], ['invalidate', 'sibling']],
  [['invalidate', 'peer'], ['write', 'peer', 'restored'], ['invalidate', 'neighbor']],
  [['invalidate', 'otherTenant'], ['read', 'otherTenant'], ['invalidate', 'primary']],
  [['invalidate', 'vacant'], ['invalidate', 'neighbor'], ['write', 'neighbor', 'reopened']],
] as const satisfies readonly (readonly Operation[])[];

const revocationPlans = [
  { beforeLocal: [], afterLocal: [['revoke']] },
  { beforeLocal: [], afterLocal: [['revoke', 'device_unbound'], ['revoke']] },
  {
    beforeLocal: [
      ['revoke', 'session_expired'],
      ['write', 'sibling', 'new session'],
      ['write', 'peer', 'new session peer'],
    ],
    afterLocal: [['revoke', 'control_epoch_changed']],
  },
  {
    beforeLocal: [['revoke'], ['read', 'peer']],
    afterLocal: [['revoke', 'access_revoked']],
  },
] as const satisfies readonly {
  beforeLocal: readonly Operation[];
  afterLocal: readonly Operation[];
}[];

const recoveryPlans = [
  [['write', 'primary', 'recovered'], ['read', 'peer'], ['write', 'peer', 'fresh peer']],
  [['write', 'peer', 'recovered'], ['write', 'sibling', 'fresh sibling'], ['invalidate', 'primary']],
  [['write', 'otherTenant', 'recovered'], ['write', 'primary', 'fresh primary'], ['invalidate', 'otherTenant']],
  [['read', 'neighbor'], ['write', 'neighbor', 'recovered'], ['invalidate', 'vacant']],
] as const satisfies readonly (readonly Operation[])[];

function checkSequence(
  label: string,
  entries: Record<EntryName, Entry>,
  operations: readonly Operation[],
): void {
  const cache = new ScopedCacheStore();
  const expected = new Map<string, Map<string, Map<string, Value>>>();
  let generation = 0;
  let revocationReason: string | null = null;
  const reasons: string[] = [];
  const expectedReasons: string[] = [];
  cache.subscribeRevocation((reason) => reasons.push(reason));

  for (const [index, operation] of operations.entries()) {
    const context = label + ', step ' + (index + 1) + ': ' + JSON.stringify(operation);

    if (operation[0] === 'revoke') {
      const reason = operation[1] ?? 'session_revoked';
      expected.clear();
      generation++;
      revocationReason = reason;
      expectedReasons.push(reason);
      cache.clearAllOnRevocation(operation[1]);
    } else {
      const { scope, key } = entries[operation[1]];
      const { tenantId, opportunityId } = scope;
      const opportunities = expected.get(tenantId);
      const items = opportunities?.get(opportunityId);

      switch (operation[0]) {
        case 'read':
          expect(cache.get<Value>(scope, key), context).toBe(items?.get(key));
          break;
        case 'write': {
          const tenant = opportunities ?? new Map<string, Map<string, Value>>();
          const opportunity = items ?? new Map<string, Value>();
          opportunity.set(key, operation[2]);
          tenant.set(opportunityId, opportunity);
          expected.set(tenantId, tenant);
          cache.set(scope, key, operation[2]);
          break;
        }
        case 'invalidate': {
          const count = items?.size ?? 0;
          opportunities?.delete(opportunityId);
          expect(cache.invalidateOpportunity(tenantId, opportunityId), context).toBe(count);
          break;
        }
      }
    }

    const probes = Object.values(entries);
    const size = [...expected.values()].reduce(
      (total, opportunities) =>
        total + [...opportunities.values()].reduce((sum, items) => sum + items.size, 0),
      0,
    );
    expect(
      {
        values: probes.map(({ scope, key }) => cache.get<Value>(scope, key)),
        size: cache.size,
        generation: cache.generation,
        reason: cache.revocationReason,
        reasons,
      },
      context,
    ).toStrictEqual({
      values: probes.map(({ scope, key }) =>
        expected.get(scope.tenantId)?.get(scope.opportunityId)?.get(key),
      ),
      size,
      generation,
      reason: revocationReason,
      reasons: expectedReasons,
    });
  }
}

describe('mobile ScopedCacheStore', () => {
  it('keeps ordinary scopes independent and counts an exact-key overwrite once', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: 'tenant', opportunityId: 'first' };
    const second = { tenantId: 'tenant', opportunityId: 'second' };
    const value = { title: 'Revised draft' };

    expect(cache.get(first, 'draft')).toBeUndefined();
    cache.set(first, 'draft', 'original');
    cache.set(second, 'draft', 'parallel');
    cache.set(first, 'draft', value);
    expect(cache.get(first, 'draft')).toBe(value);
    expect(cache.size).toBe(2);
    expect(cache.invalidateOpportunity(first.tenantId, first.opportunityId)).toBe(1);
    expect(cache.get(first, 'draft')).toBeUndefined();
    expect(cache.get(second, 'draft')).toBe('parallel');
    expect(cache.invalidateOpportunity(first.tenantId, first.opportunityId)).toBe(0);
    expect(cache.generation).toBe(0);
    expect(cache.revocationReason).toBeNull();
  });

  it('keeps opp1 / sub::draft separate from opp1::sub / draft during writes and overwrites', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: 'tenant', opportunityId: 'opp1' };
    const second = { tenantId: 'tenant', opportunityId: 'opp1::sub' };
    cache.set(first, 'sub::draft', 'first draft');
    cache.set(second, 'draft', 'second draft');

    expect(cache.get(first, 'sub::draft')).toBe('first draft');
    expect(cache.get(second, 'draft')).toBe('second draft');
    cache.set(first, 'sub::draft', 'first revision');
    expect(cache.get(second, 'draft')).toBe('second draft');
    expect(cache.get(first, 'sub::draft')).toBe('first revision');
    expect(cache.size).toBe(2);
  });

  it('invalidates only the exact tenant and opportunity, even when the target is absent', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: 'tenant', opportunityId: 'opp1' };
    const second = { tenantId: 'tenant', opportunityId: 'opp1::sub' };
    const otherTenant = { tenantId: 'tenant::opp1', opportunityId: 'sub' };
    cache.set(second, 'draft', 'second draft');
    cache.set(otherTenant, 'notes', 'other tenant');

    expect(cache.invalidateOpportunity(first.tenantId, first.opportunityId)).toBe(0);
    cache.set(first, 'notes', 'first notes');
    cache.set(first, 'draft', undefined);
    cache.set(first, 'draft', undefined);
    expect(cache.invalidateOpportunity(first.tenantId, first.opportunityId)).toBe(2);
    expect(cache.get(first, 'notes')).toBeUndefined();
    expect(cache.get(second, 'draft')).toBe('second draft');
    expect(cache.get(otherTenant, 'notes')).toBe('other tenant');
    expect(cache.size).toBe(2);
  });

  it('rejects each empty key component while retaining whitespace as a literal key', () => {
    const cache = new ScopedCacheStore();
    const valid = { tenantId: ' ', opportunityId: '\t' };
    const error = 'ScopedCacheStore requires non-empty tenantId, opportunityId, and key';
    cache.set(valid, '  ', false);

    for (const { scope, key } of [entry('', '\t', '  '), entry(' ', '', '  '), entry(' ', '\t', '')]) {
      expect(() => cache.get(scope, key)).toThrow(error);
      expect(() => cache.set(scope, key, true)).toThrow(error);
    }

    expect(cache.invalidateOpportunity('', valid.opportunityId)).toBe(0);
    expect(cache.invalidateOpportunity(valid.tenantId, '')).toBe(0);
    expect(cache.get(valid, '  ')).toBe(false);
    expect(cache.size).toBe(1);
  });

  it('resets before notifying, advances every revocation, defaults the reason and supports unsubscribe', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: '租户', opportunityId: '机会::A' };
    const second = { tenantId: '租户::机会', opportunityId: 'B' };
    const observed: unknown[] = [];
    const unsubscribe = cache.subscribeRevocation((reason) => {
      observed.push({
        reason,
        generation: cache.generation,
        size: cache.size,
        lastReason: cache.revocationReason,
        first: cache.get(first, 'draft'),
        second: cache.get(second, 'draft'),
      });
    });

    cache.set(first, 'draft', 0);
    cache.set(second, 'draft', null);
    expect(cache.invalidateOpportunity(first.tenantId, 'missing')).toBe(0);
    expect(observed).toHaveLength(0);
    cache.clearAllOnRevocation('device_unbound');
    cache.clearAllOnRevocation();
    unsubscribe();
    cache.set(second, 'draft', 'new session');
    expect(cache.get(second, 'draft')).toBe('new session');
    cache.clearAllOnRevocation('session_expired');

    const cleared = { size: 0, first: undefined, second: undefined };
    expect(observed).toStrictEqual([
      { ...cleared, reason: 'device_unbound', generation: 1, lastReason: 'device_unbound' },
      { ...cleared, reason: 'session_revoked', generation: 2, lastReason: 'session_revoked' },
    ]);
    expect(cache.get(second, 'draft')).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.generation).toBe(3);
    expect(cache.revocationReason).toBe('session_expired');
  });

  it('matches a nested-Map state machine for 1,024 distinct operation sequences', () => {
    const signatures = new Set<string>();
    let cases = 0;

    for (const [writeIndex, order] of writeOrders.entries()) {
      const writes: Operation[] = order.flatMap((name): Operation[] => [
        ['write', name, name],
        ['read', name],
      ]);
      for (const [overwriteIndex, overwrite] of overwritePlans.entries()) {
        for (const [localIndex, local] of localPlans.entries()) {
          for (const [revocationIndex, revocation] of revocationPlans.entries()) {
            for (const [recoveryIndex, recovery] of recoveryPlans.entries()) {
              const operations: Operation[] = [
                ['read', 'primary'],
                ...writes,
                ...overwrite,
                ...revocation.beforeLocal,
                ...local,
                ...revocation.afterLocal,
                ...recovery,
              ];
              // Count distinct traces without IDs, payloads or revocation reasons.
              const signature = JSON.stringify(
                operations.map(([action, target]) => [action, action === 'revoke' ? null : target]),
              );
              expect(signatures.has(signature), signature).toBe(false);
              signatures.add(signature);

              const fixtureIndex = writeIndex + 2 * overwriteIndex + localIndex
                + 2 * revocationIndex + recoveryIndex;
              const [fixture, primary, peer] = keyPairs[fixtureIndex % keyPairs.length]!;
              const { tenantId, opportunityId } = primary.scope;
              checkSequence(
                'case ' + (cases + 1) + ' (' + fixture + ')',
                {
                  primary,
                  peer,
                  sibling: entry(tenantId, opportunityId, primary.key + '\u0000'),
                  neighbor: entry(tenantId, opportunityId + '\u0000', primary.key),
                  otherTenant: entry(tenantId + '\u0000', opportunityId, primary.key),
                  vacant: entry(tenantId + '\u0000', opportunityId + '\u0000', primary.key),
                },
                operations,
              );
              cases++;
            }
          }
        }
      }
    }

    expect(signatures.size).toBe(cases);
    expect(cases).toBe(1_024);
    console.log('R6F_CASES=' + cases);
  }, 30_000);
});
